// What on an agent's screen is no news: a recap it shows by itself, and the
// commands it offers while one is typed.
import { stripVTControlCharacters } from 'node:util';

// After a long pause Claude Code puts a line above its prompt by itself, about turns
// that are long over:
//   ※ recap: Goal: … Next: … (disable recaps in /config)
// That is no news and no context. What it or its user wrote has a mark in front or
// is set in, so this starts in the first column alone. It ends at an empty row.
// -> the rows, with empty ones in its place.
const RECAP = /^※ recap:(?:\s|$)/;
const GOES_ON = /^(?:\s+[^\s⎿]|(?!esc to interrupt)[\p{L}\p{N}("'“‘`])/u;
export function withoutRecap(rows, agent) {
  if (agent !== 'Claude Code') return rows;
  let inside = false;
  return rows.map((row) => {
    const text = stripVTControlCharacters(row);
    inside = RECAP.test(text) || (inside && GOES_ON.test(text));
    return inside ? '' : row;
  });
}

// While "/ex" is typed to an agent it lists commands, right at its input box: above it
// in Claude Code, below it in Codex and in earlier versions.
//   "  ❯ /exit        Exit the CLI"
//   "    /context     Show what fills the context"
// A row is set in and says what the command does, unlike a message in the
// transcript, "❯ /exit". `at`: the row of the input.
// -> { from, to, selected }, the command that Enter takes, or null.
const OFFERED = /^\s+(?:[›❯>]\s+)?(\/[a-z][\w:-]*)(?:\s{2,}\S.*|\s*)$/i;
const MARKED = /^\s+[›❯>]\s/;
const WRAPPED = /^\s{12,}[^\s/]/;
const EDGE = /^\s*[-─━═╭╮╰╯]{3,}\s*$/;
export function offeredCommands(rows, at) {
  for (const step of [-1, 1]) {
    let i = at + step;
    if (EDGE.test(rows[i] ?? '')) i += step;
    if (step > 0 && rows[i] !== undefined && !rows[i].trim()) i++;
    const start = i;
    while (OFFERED.test(rows[i] ?? '') || WRAPPED.test(rows[i] ?? '')) i += step;
    const [from, to] = step < 0 ? [i + 1, start + 1] : [start, i];
    const list = rows.slice(from, to).filter((row) => OFFERED.test(row));
    // Above, only a list with a mark in it is one. Below, the first is meant.
    const row = list.find((r) => MARKED.test(r)) ?? (step > 0 ? list[0] : undefined);
    if (row) return { from, to, selected: OFFERED.exec(row)[1] };
  }
  return null;
}
// The rows without that list, which is about what is being typed, and no news.
export function withoutOffered(rows) {
  const plain = rows.map((row) => stripVTControlCharacters(row).trimEnd());
  const at = plain.findLastIndex((row) => /^[›❯]\s*\/\S*$/.test(row));
  const found = at < 0 ? null : offeredCommands(plain, at);
  return found ? rows.map((row, i) => (i >= found.from && i < found.to ? '' : row)) : rows;
}
