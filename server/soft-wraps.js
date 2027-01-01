// Where the terminal broke a line that was too long for it, as tmux knows it, and
// not where a program began a new one.
const WIDE = /\p{Emoji_Presentation}|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;
const width = (text) => [...text].reduce((sum, c) => sum + (/[\p{M}\u200d\ufe0f]/u.test(c) ? 0 : WIDE.test(c) ? 2 : 1), 0);
const lead = (text) => text.length - text.trimStart().length;

// `rows`: of a capture, and `joined`: of the same with -J, at `cols` columns ->
// Map of the index of each row that goes on in the next to the spaces between
// the two, or null when these are not of the same screen. tmux can remember a
// break where something shorter has been drawn since, so that is not one.
export function softWraps(rows, joined, cols) {
  const wraps = new Map();
  let i = 0;
  for (let line of joined) {
    line = line.trimEnd();
    for (;; i++) {
      if (i >= rows.length) {
        if (line) return null;
        break;
      }
      const row = rows[i].trimEnd();
      if (!line.startsWith(row)) return null;
      line = line.slice(row.length);
      if (!line.trim()) {
        i++;
        break;
      }
      const spaces = lead(line) - lead(rows[i + 1] ?? '');
      if (spaces < 0) return null;
      if (width(row) + spaces >= cols - 1) wraps.set(i, spaces);
      line = line.slice(spaces);
    }
  }
  return rows.slice(i).some((row) => row.trim()) ? null : wraps;
}

// -> { lines, at }: the rows in one piece again, and in which line each is.
export function unwrap(rows, wraps) {
  const lines = [];
  const at = [];
  rows.forEach((row, i) => {
    if (wraps?.has(i - 1)) lines[lines.length - 1] += ' '.repeat(wraps.get(i - 1)) + row;
    else lines.push(row);
    at.push(lines.length - 1);
  });
  return { lines, at };
}
