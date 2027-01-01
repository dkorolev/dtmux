// A list to choose from, as a program draws it: its items, and which of them is
// highlighted. Of the screen alone, and never sent anywhere by this file.
import { isSessionPicker } from './agent-exit.js';

const UNITS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, mo: 2592000, y: 31536000 };
const AGE = /^(?:(\d+|an?) ?(s|m|h|d|w|mo|y|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?) ago|(just now|now)|(yesterday))(?=$|[\s·])/i;
// "19 minutes ago · main" -> { text, seconds, rest }, or null.
export function ageOf(text) {
  const m = AGE.exec(text);
  if (!m) return null;
  const unit = m[2]?.toLowerCase();
  const seconds = m[3] ? 0 : m[4] ? UNITS.d : (/^an?$/i.test(m[1]) ? 1 : Number(m[1])) * UNITS[unit.startsWith('mo') ? 'mo' : unit[0]];
  return { text: m[0], seconds, rest: text.slice(m[0].length).replace(/^[\s·]+/, '') };
}

// What is on the screen, apart from what moves by itself.
const MOVES = /\((?:\d+[hms] ?)+[^()]*\)|[\u2800-\u28ff◐◓◑◒✻✽✶✳✢·∷]/g;
export const screenMark = (rows) => rows.map((row) => row.replace(MOVES, '').trimEnd()).filter(Boolean).slice(-30).join('\n');

const plain = (row) => row.replace(/[│┃]/g, ' ').trimEnd();
const isRule = (row) => /^\s*[─━╭╮╰╯-]{3,}/.test(row);
const MARK = /^(\s*)([❯›▸▶➤→>])(\s+)(?=\S)/;
const indent = (row) => row.length - row.trimStart().length;
const squeeze = (s) => s.trim().replace(/\s+/g, ' ');

// Sessions: a title and, on the row below it, how long ago. Codex can put both
// on one row. "↑" and "↓" in front of a title say that there are more.
function sessions(rows) {
  const items = [];
  let at = -1;
  let end = 0; // the row below the last one
  let [above, below] = [false, false];
  const add = (row, label, age, detail) => {
    const mark = /^\s*([❯›↑↓])\s/.exec(row)?.[1];
    if (mark === '❯' || mark === '›') at = items.length;
    if (mark === '↑') above = true;
    if (mark === '↓') below = true;
    // Its size grows and the time goes on. It is the same session.
    items.push({ label: squeeze(label), age, detail: squeeze(detail), key: `${squeeze(label)}\n${detail.split('·').map(squeeze).filter((s) => s && !/^[\d.,]+ ?[KMG]?i?B$/i.test(s)).join('·')}` });
  };
  const bare = (row) => row.replace(/^\s*[❯›↑↓]\s+/, '').trim();
  rows.forEach((row, i) => {
    const age = ageOf(bare(row));
    if (!age) return;
    end = i + 1;
    // On one row, there is a gap between the two.
    if (/ ago\s{2,}\S|now\s{2,}\S|yesterday\s{2,}\S/i.test(row) && (/^\s*[❯›]/.test(row) || !isTitle(rows[i - 1]))) return add(row, age.rest, age, '');
    let t = i - 1;
    while (t >= 0 && !rows[t].trim()) t--;
    if (isTitle(rows[t])) add(rows[t], bare(rows[t]), age, age.rest);
  });
  const count = rows.map((row) => /^\s*Resume session \((\d+) of (\d+)\)|(?:^|[\s─])(\d+) \/ (\d+) · \d+%/i.exec(row)).find(Boolean);
  const [now, total] = count ? [Number(count[1] ?? count[3]), Number(count[2] ?? count[4])] : [null, null];
  // The place in the whole list of the first one in view.
  let first = now !== null && at >= 0 ? now - at : above ? null : 1;
  if (first !== null && (first < 1 || (total !== null && first + items.length - 1 > total))) first = null;
  if (above && first === 1) first = null;
  const all = total ?? (first === 1 && !below ? items.length : null);
  // How it is ordered can be changed in it.
  return items.length ? { kind: 'session', items, at, first, total: all, footer: rows.slice(end).filter((row) => /\besc\b|ctrl\+|⌃|↑/i.test(row)).map(squeeze).join('\n') } : null;
}
const isTitle = (row) => Boolean(row?.trim()) && !isRule(row) && !/^\s*⌕|^\s*(?:Filter:|Type to search|Resume )/i.test(row) && !ageOf(row.replace(/^\s*[❯›↑↓]\s+/, '').trim());

const NUMBER = /^(\d{1,2})[.)]\s+(\S.*)$/;
const HINTS = /\b(?:enter|return|esc|tab|space)\b|↵|⏎|↑|↓/i;
const BOX = /^(?:\[[ xX✓✔]?\]|[◯◉☐☑☒○●]) +/;

// Any other list: rows under and over the one with a mark, in one column.
function choices(rows) {
  for (let m = rows.length - 1; m >= 0; m--) {
    const mark = MARK.exec(rows[m]);
    if (!mark) continue;
    const column = mark[0].length;
    const text = (i) => rows[i].slice(i === m ? column : 0).trim();
    const numbered = NUMBER.exec(text(m));
    const picked = [m];
    if (numbered) {
      for (const step of [-1, 1]) {
        let want = Number(numbered[1]) + step;
        for (let i = m + step, blank = 0; i >= 0 && i < rows.length && blank < 2; i += step) {
          const n = NUMBER.exec(text(i));
          if (n && Math.abs(indent(rows[i]) - column) <= 1 && Number(n[1]) === want) {
            picked.push(i);
            want += step;
            blank = 0;
          } else if (!rows[i].trim()) blank++;
          else if (indent(rows[i]) <= column) break;
        }
      }
    } else {
      for (const step of [-1, 1])
        for (let i = m + step; i >= 0 && i < rows.length && rows[i].trim() && !isRule(rows[i]) && indent(rows[i]) >= column; i += step)
          if (indent(rows[i]) === column && !(step < 0 && /[:?]$/.test(rows[i])) && !(HINTS.test(rows[i]) && / · |  +|\bto\b/.test(text(i)))) picked.push(i);
    }
    picked.sort((a, b) => a - b);
    if (picked.length < 2) continue;
    const [before, after] = [rows.slice(0, picked[0]).filter((r) => r.trim()).at(-1), rows.slice(picked.at(-1) + 1).filter((r) => r.trim())];
    const hinted = after.some((row) => HINTS.test(row));
    // What somebody types to an agent stands between two lines, and can have a
    // list in it. And what is far up on the screen is of the past.
    if ((before && isRule(before) && after[0] && isRule(after[0])) || after.length > 8 || (!numbered && !hinted)) return null;
    const items = picked.map((i) => {
      const n = numbered ? NUMBER.exec(text(i)) : null;
      const label = squeeze(n ? n[2] : text(i));
      return { label: label.replace(BOX, ''), box: BOX.test(label), number: n ? Number(n[1]) : null, detail: '', age: null, key: label };
    });
    // What is asked is above it: "Yes" is about that, and about nothing else.
    const asked = rows.slice(0, picked[0]);
    const question = squeeze(asked.filter((r) => r.trim() && !isRule(r)).at(-1) ?? '').slice(0, 200);
    return { kind: 'item', question, context: screenMark(asked), items, at: picked.indexOf(m), first: numbered ? items[0].number : 1, total: items.length };
  }
  return null;
}

// `rows`: the screen. -> { kind: 'session' or 'item', items: [{ label, detail,
// age, number, box, key }], at, first, total }, or null. `at`: the index of the
// highlighted one, -1 when that is not to be seen. `first`: the place of items[0]
// in the whole list, and `total` how long that is, null when they are not known.
// `question` and `context` of an 'item' list: the line over it, and all above.
export function readMenu(rows, agent) {
  const lines = rows.map(plain);
  if (agent && isSessionPicker(rows, agent)) return sessions(lines);
  return choices(lines);
}
// The same list with the same one highlighted? Times and sizes may differ.
export const menuMark = (menu) => JSON.stringify([menu.kind, menu.context, menu.first, menu.at, menu.items.map((item) => item.key)]);
