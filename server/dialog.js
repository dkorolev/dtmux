// A form drawn with characters in a terminal: text fields, choices, and a
// button. Esc leaves it. Used by a tab's helper before it makes a machine (see sandbox.js).
//
//   fields: [{ name, label, value, hint?, ... }], and one of
//     choices: [{ value, label }]   one of these
//     check: true                   yes or no, `value` a boolean
//     list: { items, add, remove }  what is typed is added: `await add(text,
//                                   { ask, signal })`; each item has a label
//
// The state and the drawing are plain functions, so they can be tested
// without a terminal; runForm() connects them to one.
const WIDTH = 74;
const LABEL = 17;
const NOTE_LINES = 3;
const LIST_LINES = 3;
const PAUSE_MS = 600;

export const newForm = ({ title, fields, ok = 'Create' }) => ({ title, ok, fields: fields.map((f) => ({ ...f, at: String(f.value).length })), on: 0, problem: '', busy: '', question: '' });

// Splits what the terminal sent into keys: named ones, and text as it is.
export function keysOf(text) {
  const names = {
    '\x1b[A': 'up', '\x1bOA': 'up', '\x1b[B': 'down', '\x1bOB': 'down', '\x1b[C': 'right', '\x1bOC': 'right', '\x1b[D': 'left', '\x1bOD': 'left',
    '\x1b[Z': 'back', '\t': 'down', '\r': 'enter', '\n': 'enter', '\x7f': 'erase',
    // Backspace with Ctrl or Option (and Cmd, see the page's keyHandler), as terminals send it.
    '\b': 'word', '\x17': 'word', '\x1b\x7f': 'word', '\x1b\b': 'word', '\x1b[127;3u': 'word', '\x1b[127;5u': 'word', '\x1b[127;9u': 'word',
    '\x01': 'home', '\x05': 'end',
    '\x1b[H': 'home', '\x1b[F': 'end', '\x03': 'cancel', '\x04': 'cancel', '\x1b': 'cancel',
  };
  const out = [];
  // eslint-disable-next-line no-control-regex
  for (const [k] of String(text).matchAll(/\x1b[\x7f\b]|\x1b\[20[01]~|\x1b[[O][0-9;]*[A-Za-z~]|[\s\S]/gu)) {
    if (names[k]) out.push({ key: names[k] });
    else if (k >= ' ' && k !== '\x7f' && !k.startsWith('\x1b')) out.push({ text: k });
  }
  return out;
}

// One key: changes the form, and says 'ok' or 'cancel' when that is it, or
// 'add' when what is typed in a list's field is to be added.
export function press(form, { key, text }, now = Date.now()) {
  const count = form.fields.length + 1; // and the button
  const field = form.fields[form.on];
  if (field?.value && (key === 'erase' || key === 'word')) field.erased = now;
  const put = (value, at) => Object.assign(field, { value, at });
  if (key === 'cancel') return 'cancel';
  if (key === 'up' || key === 'back') form.on = (form.on + count - 1) % count;
  else if (key === 'down') form.on = (form.on + 1) % count;
  else if (!field) {
    if (key === 'enter' || text === ' ') return 'ok';
  } else if (key === 'enter') {
    if (field.list && field.value.trim()) return 'add';
    form.on += 1;
  } else if (field.check) {
    if (text === ' ' || key === 'left' || key === 'right') field.value = !field.value;
  } else if (field.list && !field.value && (key === 'erase' || key === 'word')) {
    // A press of its own takes the last one out, not the rest of a held-down
    // Backspace that has just emptied the field.
    const last = field.list.items.at(-1);
    if (last && now - (field.erased ?? 0) > PAUSE_MS) field.list.remove(last);
    field.erased = now;
  }
  else if (field.choices) {
    const n = field.choices.length;
    const now = field.choices.findIndex((c) => c.value === field.value);
    if (key === 'right' || text === ' ') field.value = field.choices[(now + 1) % n].value;
    if (key === 'left') field.value = field.choices[(now + n - 1) % n].value;
  } else if (text) put(field.value.slice(0, field.at) + text + field.value.slice(field.at), field.at + text.length);
  else if (key === 'erase' && field.at > 0) put(field.value.slice(0, field.at - 1) + field.value.slice(field.at), field.at - 1);
  else if (key === 'word') {
    // The word before the cursor, and what stands between the two.
    const kept = field.value.slice(0, field.at).replace(/([\p{L}\p{N}_]+[^\p{L}\p{N}_]*|[^\p{L}\p{N}_]+)$/u, '');
    put(kept + field.value.slice(field.at), kept.length);
  }
  else if (key === 'left') field.at = Math.max(0, field.at - 1);
  else if (key === 'right') field.at = Math.min(field.value.length, field.at + 1);
  else if (key === 'home') field.at = 0;
  else if (key === 'end') field.at = field.value.length;
  return null;
}

const fit = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));

export function wrap(text, n) {
  const lines = [''];
  for (const word of String(text).split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last && last.length + 1 + word.length > n) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}

// The lines of the form. Always the same number of them, so nothing moves:
// hints and problems have their own place under the buttons. `color` false: characters only.
export function draw(form, { color = true } = {}) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const inner = WIDTH - 4;
  const row = (s, plain) => `${c(36, '│')} ${s}${' '.repeat(Math.max(0, inner - plain))} ${c(36, '│')}`;
  const line = (s, code) => row(code ? c(code, fit(s, inner)) : fit(s, inner), inner);
  const out = [c(36, `┌─ ${form.title} ${'─'.repeat(Math.max(0, WIDTH - form.title.length - 5))}┐`), line('')];
  // From a label to its value on the right: a few dots, hardly brighter than the background.
  const leader = (n) => c('38;5;237', Array.from({ length: n }, (_, i) => (i % 4 === 1 && i < n - 1 ? '.' : ' ')).join(''));
  form.fields.forEach((f, i) => {
    const on = i === form.on;
    const room = inner - LABEL - 3;
    const label = `${on ? '›' : ' '} ${f.label.padEnd(LABEL - 1)}`;
    let body;
    if (f.check) {
      const text = f.value ? '[x]' : '[ ]';
      body = leader(room - 4) + (on ? c(7, text) : text) + ' ';
    } else if (f.choices) {
      const now = f.choices.find((x) => x.value === f.value);
      const text = fit(`‹ ${now?.label ?? f.value} ›`, room - 1).trimEnd();
      body = leader(room - text.length - 1) + (on ? c(7, text) : text) + ' ';
    } else {
      // The part of a long value that has the cursor in it.
      const end = Math.max(Math.min(f.value.length, f.at + room - 1), Math.min(f.value.length, room - 1));
      const from = Math.max(0, end - room + 1);
      const shown = `${f.value.slice(from, end)} `; // the last cell is for the cursor
      const at = f.at - from;
      body = leader(room - shown.length) + (on && color ? `${shown.slice(0, at)}\x1b[7m${shown[at]}\x1b[0m${shown.slice(at + 1)}` : shown);
    }
    out.push(row(`${on ? c(1, label) : label} ${body}`, LABEL + 2 + room));
    if (!f.list) return;
    const all = f.list.items.map((x) => x.label);
    const shown = all.length > LIST_LINES ? [`and ${all.length - LIST_LINES + 1} more`, ...all.slice(1 - LIST_LINES)] : all;
    for (let n = 0; n < LIST_LINES; n++) {
      const text = shown[n] ? fit(shown[n], room - 1).trimEnd() : '';
      out.push(row(' '.repeat(LABEL + 2 + room - 1 - text.length) + c(32, text) + ' ', LABEL + 2 + room));
    }
  });
  out.push(line(''));
  const button = (n, text) => (form.on === n ? c(7, `[ ${text} ]`) : `[ ${text} ]`);
  const n = form.fields.length;
  out.push(row(`  ${button(n, form.ok)}`, form.ok.length + 6));
  const [note, code] = form.question ? [form.question, 33] : form.busy ? [form.busy, 36] : form.problem ? [form.problem, 31] : [form.fields[form.on]?.hint ?? '', 2];
  const notes = wrap(note, inner - 2);
  out.push(line(''));
  for (let i = 0; i < NOTE_LINES; i++) out.push(line(`  ${notes[i] ?? ''}`, code));
  out.push(line('  Tab, arrows: move · Enter: next · Esc: cancel', 2), c(36, `└${'─'.repeat(WIDTH - 2)}┘`));
  return out;
}

const valuesOf = (form) => Object.fromEntries(form.fields.map((f) => [f.name, f.list ? f.list.items : f.check ? f.value : f.value.trim()]));

// Shows the form until it is accepted. `check(values)` gives what to return,
// or throws with a sentence that the form then shows. Null: cancelled, or no
// terminal to ask in.
export async function runForm(spec, check, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) return null;
  const form = newForm(spec);
  // Drawn over what is there, in one write: clearing first would flicker.
  const show = () => output.write(`\x1b[?2026h\x1b[?25l\x1b[H\x1b[K\r\n${draw(form).map((l) => `  ${l}\x1b[K`).join('\r\n')}\r\n\x1b[J\x1b[?2026l`);
  input.setRawMode(true);
  input.resume();
  try {
    show();
    return await new Promise((resolve) => {
      const keys = []; // pressed while the ones before them are worked on
      let running = false;
      let ended = false;
      let answer = null; // waits for a key: { keys, resolve }
      let abort = null;
      const done = (result) => {
        ended = true;
        input.off('data', on);
        resolve(result);
      };
      // A question under the form; its answer is one of `among`, or null.
      const ask = (text, among) =>
        new Promise((res) => {
          keys.length = 0; // typed before it was asked: no answer to it
          form.question = text;
          answer = { among, res };
          show();
        });
      const reply = (k) => {
        const key = k.key === 'cancel' ? null : k.text?.toLowerCase();
        if (key !== null && !answer.among.includes(key)) return;
        const { res } = answer;
        answer = null;
        form.question = '';
        show();
        res(key);
      };
      const work = async (busy, fn) => {
        abort = new AbortController();
        Object.assign(form, { problem: '', busy });
        show();
        try {
          return { value: await fn(abort.signal) };
        } catch (e) {
          form.problem = e.message;
          keys.length = 0;
          return null;
        } finally {
          abort = null;
          form.busy = '';
        }
      };
      const addTo = async (field) => {
        const text = field.value.trim();
        const did = await work(`Taking ${text}…`, (signal) => field.list.add(text, { ask, signal }));
        if (did) Object.assign(field, { value: '', at: 0 });
        return did;
      };
      const pump = async () => {
        if (running) return;
        running = true;
        while (keys.length && !ended) {
          form.problem = '';
          const said = press(form, keys.shift());
          if (said === 'cancel') return done(null);
          if (said === 'add') await addTo(form.fields[form.on]);
          if (said !== 'ok') continue;
          // Typed into a list's field and not added yet: meant all the same.
          let all = true;
          for (const f of form.fields) if (all && f.list && f.value.trim() && !(await addTo(f))) all = false;
          if (!all || ended) continue;
          const result = await work('Checking…', () => check(valuesOf(form)));
          if (result) return ended || done(result.value);
        }
        running = false;
        if (!ended) show();
      };
      const on = (data) => {
        for (const k of keysOf(data.toString('utf8'))) {
          if (answer) reply(k);
          else if (form.busy && k.key === 'cancel') {
            if (form.busy === 'Checking…') return done(null);
            abort?.abort();
          } else keys.push(k);
        }
        pump();
      };
      input.on('data', on);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    output.write('\x1b[?25h\x1b[H\x1b[2J');
  }
}
