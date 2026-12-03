// Finds, in a pane's output, what deserves a glow on its tab: a program's
// desktop notification, the shell saying a command started or ended (with
// its exit code), and the bell.
//
// Recognised, as raw pane output (control mode's %output is the bytes the
// program wrote, before tmux parses them):
//   OSC 9 ; text                    iTerm2 / ConEmu notification (not 9;4;… progress)
//   OSC 777 ; notify ; title ; body urxvt, Ghostty, foot
//   OSC 99 ; meta ; payload         kitty (d=0 chunks, p=title|body, e=1 base64)
//   OSC 133 ; C  /  OSC 133 ; D ; code   shell integration: command start / end
//   OSC 633 ; C / D ; code / E ; cmdline VS Code's flavour of the same
//   BEL outside any sequence        the bell
// and each of them wrapped in tmux's passthrough (ESC P tmux; … ESC \), which
// programs running under tmux, Claude Code for one, use for notifications.
import { StringDecoder } from 'node:string_decoder';

const MAX_STRING = 8192;
const SPECIAL = /[\x07\x1b]/g;

export class AlertScanner {
  constructor() {
    this.state = 'ground'; // ground | esc | osc | osc-esc | str | str-esc
    this.buf = '';
    this.over = false; // the string in progress is too long to be one of ours
    this.decoder = new StringDecoder('utf8'); // a character split across chunks
    this.kitty = new Map(); // kitty notification id -> { title, body }
  }

  // Bytes from the pane -> [{ kind: 'notify', title, body } | { kind: 'start' }
  //   | { kind: 'end', code } | { kind: 'command', text } | { kind: 'bell' }]
  feed(data) {
    const events = [];
    this._scan(typeof data === 'string' ? data : this.decoder.write(data), events, 0);
    return events;
  }

  _scan(text, events, depth) {
    for (let i = 0; i < text.length; i++) {
      if (this.state === 'ground') {
        // Most output is plain text: skip to the next ESC or BEL.
        SPECIAL.lastIndex = i;
        if (!SPECIAL.exec(text)) return;
        i = SPECIAL.lastIndex - 1;
      }
      const c = text[i];
      switch (this.state) {
        case 'ground':
          if (c === '\x1b') this.state = 'esc';
          else if (c === '\x07') events.push({ kind: 'bell' });
          break;
        case 'esc':
          if (c === ']') this._begin('osc');
          else if (c === 'P' || c === '_' || c === '^' || c === 'X') this._begin('str');
          else this.state = c === '\x1b' ? 'esc' : 'ground';
          break;
        case 'osc':
          if (c === '\x07') this._end(events, depth);
          else if (c === '\x1b') this.state = 'osc-esc';
          else this._add(c);
          break;
        case 'osc-esc':
          if (c === '\\') this._end(events, depth);
          else {
            // ESC inside an OSC ends it unfinished; this ESC starts what comes next.
            this.state = 'esc';
            i--;
          }
          break;
        case 'str':
          if (c === '\x1b') this.state = 'str-esc';
          else this._add(c);
          break;
        case 'str-esc':
          // tmux passthrough doubles every ESC inside it.
          if (c === '\x1b') {
            this._add(c);
            this.state = 'str';
          } else if (c === '\\') this._end(events, depth);
          else {
            this.state = 'esc';
            i--;
          }
          break;
      }
    }
  }

  _begin(state) {
    this.state = state;
    this.kind = state;
    this.buf = '';
    this.over = false;
  }

  _add(c) {
    if (this.buf.length < MAX_STRING) this.buf += c;
    else this.over = true; // skipped to its end
  }

  _end(events, depth) {
    const { buf: body, kind, over } = this;
    this.state = 'ground';
    this.buf = '';
    this.over = false;
    if (over) return;
    if (kind === 'osc') this._osc(body, events);
    else if (body.startsWith('tmux;') && depth < 2) {
      // What a program meant for the terminal outside tmux. A sequence cut
      // short in there does not spill into the pane's own.
      this._scan(body.slice(5), events, depth + 1);
      this.state = 'ground';
      this.buf = '';
      this.over = false;
    }
  }

  _osc(body, events) {
    const semi = body.indexOf(';');
    const code = semi === -1 ? body : body.slice(0, semi);
    const rest = semi === -1 ? '' : body.slice(semi + 1);
    if (code === '9') {
      // ConEmu uses 9;<n>;… for other things (9;4 is a progress bar).
      if (rest && !/^\d+(;|$)/.test(rest)) events.push({ kind: 'notify', title: '', body: clean(rest) });
    } else if (code === '777') {
      const [what, title = '', ...more] = rest.split(';');
      if (what === 'notify') events.push({ kind: 'notify', title: clean(title), body: clean(more.join(';')) });
    } else if (code === '99') this._kitty(rest, events);
    else if (code === '133' || code === '633') {
      // 633;E;<command line>[;<nonce>]: the line has its own ';' escaped.
      const [what, arg] = rest.split(';');
      if (what === 'C') events.push({ kind: 'start' });
      else if (what === 'D') events.push({ kind: 'end', code: /^-?\d+$/.test(arg ?? '') ? Number(arg) : null });
      else if (what === 'E' && code === '633' && arg) events.push({ kind: 'command', text: clean(unescape633(arg)) });
    }
  }

  _kitty(rest, events) {
    const semi = rest.indexOf(';');
    if (semi === -1) return;
    const meta = Object.fromEntries(
      rest
        .slice(0, semi)
        .split(':')
        .filter(Boolean)
        .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]),
    );
    let payload = rest.slice(semi + 1);
    if (meta.e === '1') payload = Buffer.from(payload, 'base64').toString('utf8');
    const id = meta.i ?? '';
    const n = this.kitty.get(id) ?? { title: '', body: '' };
    const part = meta.p ?? 'title';
    if (part === 'title') n.title += payload;
    else if (part === 'body') n.body += payload;
    else return; // icons, buttons, queries: not shown
    if (meta.d === '0') {
      if (this.kitty.size < 16) this.kitty.set(id, n);
      return;
    }
    this.kitty.delete(id);
    if (n.title || n.body) events.push({ kind: 'notify', title: clean(n.title), body: clean(n.body) });
  }
}

// VS Code's 633;E escapes `\` as `\\` and other bytes as `\xNN`.
function unescape633(s) {
  return s.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_, a, hex) => (hex ? String.fromCharCode(parseInt(hex, 16)) : '\\'));
}

const clean = (s) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500);
