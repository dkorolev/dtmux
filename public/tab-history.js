// Which summaries of a tab say the same thing again. Used by the page, for
// what it lists, and by the daemon, for what it writes.

// Text cut to `max` at a word. Older summaries were cut anywhere, at 240.
export function clip(text, max = 240) {
  const s = String(text ?? '');
  if (s.length < max || (s.length === max && /[.!?…]$/.test(s))) return s;
  return s.slice(0, max - 1).replace(/\s+\S*$/, '').replace(/[\s,;:—-]+$/, '') + '…';
}

const calm = (state) => (state === 'done' ? 'idle' : state); // an older name
const GENERIC = /^(?:(?:The (?:shell|command|program)|[\w.+-]+(?: (?:Code|Agent|CLI))?) is (?:active|ready|running|starting|working(?: on your request)?(?: \(\d+(?:\/\d+|%)\))?)|The (?:last )?command succeeded|The (?:command|turn|program) (?:finished|ended)|(?:Claude Code|Codex) (?:finished|is done))\.?$/i;
export const isGeneric = (e) => ['working', 'idle', 'done', 'starting'].includes(e.state) && !e.report?.done && !e.report?.decisions && GENERIC.test(e.summary.replaceAll('`', ''));

const plain = (s) => s.toLowerCase().replace(/…$/, '').replace(/[^\p{L}\d]+/gu, ' ').trim();
// "4/17" and then "9/17" is work going on. "4 passed" and "9 passed" is not.
const facts = (s) => (s.toLowerCase().match(/\d+(?:\.\d+)?%?|\b(?:not|no|never|cannot|fail(?:s|ed|ing|ure|ures)?|errors?|broken|blocked)\b|n['’]t\b/g) ?? []).map((w) => w.replace(/^fail.*/, 'fail').replace(/^errors$/, 'error'));
const within = (a, b) => a.every((w) => b.includes(w));

// What a report says, for the archive with what is next, too.
const linesOf = (e, keys = ['done', 'decisions', 'open']) => keys.flatMap((k) => (e.report?.[k] ?? []).map((s) => `${k} ${plain(s)}`));
const ALL = ['done', 'decisions', 'open', 'next'];
// Does `b` report all that `a` does? Lines come and go as a screen scrolls.
const covers = (b, a, keys) => within(linesOf(a, keys), linesOf(b, keys));

// Only summaries from before there were reports, cut at 240, may differ in
// their words: such a one was worded anew each time.
const SAME_START = 60; // letters and digits that two of them share
const isCut = (e) => !e.report && (e.summary.endsWith('…') || e.summary.length >= 239);
const isFragment = (a, b, x, y) => a.summary.endsWith('…') && a.state !== 'error' && x.length >= SAME_START && y.startsWith(x + ' ');
export function similar(a, b) {
  if (calm(a.state) !== calm(b.state) || (a.rec && b.rec && a.rec !== b.rec)) return false;
  if (!covers(a, b) && !covers(b, a)) return false;
  const [f, g] = [facts(a.summary), facts(b.summary)];
  const agree = within(f, g) && within(g, f);
  const [x, y] = [plain(a.summary), plain(b.summary)];
  if (x === y) return agree;
  if (a.state === 'waiting') return false;
  // The same long sentence, cut earlier in one of them.
  if (isFragment(a, b, x, y) || isFragment(b, a, y, x)) return true;
  if (a.report || b.report) return false;
  let same = 0;
  while (same < Math.min(x.length, y.length) && x[same] === y[same]) same++;
  const [short, long] = x.length < y.length ? [a, b] : [b, a];
  const starts = same === plain(short.summary).length && same >= 20 && isCut(long);
  if (!starts && !(same >= SAME_START && isCut(a) && isCut(b))) return false;
  // Counts, failures and denials must agree, but one may have been cut short.
  return agree || (isCut(a) && within(f, g)) || (isCut(b) && within(g, f));
}
const sameWords = (a, b) => plain(a.summary) === plain(b.summary);

// Is `entry` in what was just written, with nothing else in between but other
// wordings of it? `recent`: oldest first.
export function isRepeat(recent, entry) {
  for (const e of [...recent].reverse()) {
    if (!similar(e, entry)) return false;
    if (sameWords(e, entry) && covers(e, entry, ALL)) return true;
  }
  return false;
}

// Two summaries become one: is their time one, too? Only while the same went on.
// `a` came first. Another run of the same command has a time of its own.
export function joinSpans(a, b) {
  if (!a?.span || !b?.span || a.rec !== b.rec) return b?.span;
  const goesOn = b.span.from <= a.span.to || (a.state === 'working' && b.state === 'working');
  return goesOn ? { ...b.span, from: Math.min(a.span.from, b.span.from), to: Math.max(a.span.to, b.span.to), ...(a.span.about ? { about: true } : {}) } : b.span;
}

// Summaries, oldest first -> what to list, newest first:
// [{ ...entry, count, variants: [entry] }]. `current` is shown elsewhere.
export function groupHistory(history, current = null) {
  const groups = [];
  const last = new Map(); // group -> where in the history it was seen last
  for (const [n, raw] of history.entries()) {
    if (!raw?.summary) continue;
    const e = { ...raw, summary: clip(raw.summary) };
    let into = null;
    // The same again, also after others that only say what went on meanwhile.
    for (let i = groups.length - 1; i >= 0; i--) {
      if ((covers(e, groups[i]) || covers(groups[i], e)) && groups[i].variants.some((v) => similar(v, e))) {
        into = groups[i];
        break;
      }
      if (groups[i].state !== 'working') break;
    }
    if (!into) {
      into = { ...e, first: e.at, count: 1, variants: [e] };
      groups.push(into);
      last.set(into, n);
      continue;
    }
    const variants = [...into.variants.filter((v) => !sameWords(v, e)), e];
    const report = covers(e, into) ? e.report : into.report; // the one that says more
    const summary = isFragment(e, into, plain(e.summary), plain(into.summary)) ? into.summary : e.summary; // the whole thought
    const span = last.get(into) === n - 1 || !e.span ? joinSpans(into, e) : e.span;
    Object.assign(into, e, { span, report, summary, first: into.first, count: into.count + 1, variants });
    last.set(into, n);
  }
  // One that was seen again since is as new as that.
  let list = groups.sort((a, b) => b.at - a.at || last.get(b) - last.get(a));
  if (current?.summary) {
    const now = { ...current, summary: clip(current.summary) };
    const at = list.findIndex((g) => covers(now, g) && g.variants.some((v) => similar(v, now)));
    if (at >= 0 && list.slice(0, at).every((g) => isGeneric(g) || g.state === 'working')) list.splice(at, 1);
  }
  const useful = list.filter((g) => !isGeneric(g));
  list = useful.length ? useful : list.slice(0, 1);
  return list.map((g) => ({ ...g, variants: g.variants.filter((v) => !sameWords(v, g)).reverse() }));
}
