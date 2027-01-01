// Commands and their output in a summary, shown as code. A model or an agent puts
// them in single backticks. Fixed rules, and summaries from before that, use a
// few set phrases instead. This finds the parts and nothing else: there is no
// Markdown and no HTML, and all of it stays text.

// From a tick at the start of a word to one at the end of a word.
const TICKS = /(?<![\p{L}\p{N}`\\])`(?![\s`])([^`\n]*[^`\s])`(?![\p{L}\p{N}`])/gu;
// Text that was cut off inside of one.
const CUT = /(?<![\p{L}\p{N}`\\])`(?![\s`])([^`\n]+)…$/u;

// "Ran make. Output was 5 files.", see ranText() and wording() in pane-watcher.js.
const SAID = /^((?:[\w ]{1,30} (?:exited|disconnected)\. )?(?:Ran|Running) )(.+?)(\. (?:Output was|Last output:) )(.+?)([.…]?)$/s;
// A dot at the end is the sentence's. The one in "git add .." before it is not.
const RAN = /^((?:Ran|Running) )(.+?)((?:(?<![\s.])\.(?: .*)?|(?<=[\s/]\.{1,3})\.(?: [\p{Lu}\d].*)?|\.|…))$/su;
const RESULT = /^(Ran )(.+?)((?:(?<![\s.])\. (?=\S)|(?<=[\s/]\.{1,3})\. (?=[\p{Lu}\d])))(?!The last command)(.+?)([.…]?)$/su;
// "Last command: make Last output: done". No dot was added to these.
const LAST = /^(Last command: )(.+?)(?:( Last output: )(.+?))?(…?)$/s;
const LAST_OUTPUT = /^((?:.*? )??Last output: )(.+?)(…?)$/s;
// "Ran python3 primes.py 30, which printed the primes 2 3 5.", by a model.
const PRINTED = /^(Ran )(.+?)(, which (?:printed|output|returned|showed)(?: the)?(?: [a-z]+){0,2} )(\d[\d\s.,:/-]*?)(\.?)$/;
const WORDS = /(?:^|\s)(?:the|a|an|all|its?|this|that|these|some|in|for|with|and|of|to|on|from|successfully|again)(?=\s|$)|^(?:\w+ )?tests\b/i;
const isProse = (s) => WORDS.test(s) && !/[;|&$<>=]/.test(s); // "for" and "in" are in loops, too

const spans = (...parts) => parts.map((text, i) => ({ text, code: i % 2 === 1 })).filter((s) => s.text);

function ticked(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(TICKS)) {
    out.push(text.slice(at, m.index), m[1]);
    at = m.index + m[0].length;
  }
  const rest = text.slice(at);
  const cut = CUT.exec(rest);
  return cut ? spans(...out, rest.slice(0, cut.index), cut[1], '…') : spans(...out, rest);
}

// -> [{ text, code }]. `rules`: fixed rules wrote it, so its phrases are exact,
// and a tick in a command is a part of that command. `shell`: and it is about a shell,
// so what follows "Ran npm test." is a line of its output.
export function codeSpans(text, { rules = false, shell = false } = {}) {
  text = String(text ?? '');
  if (rules) {
    // The rules also quote agents, and "Ran the tests." is no command.
    const m = SAID.exec(text) ?? LAST.exec(text) ?? LAST_OUTPUT.exec(text);
    if (m) {
      const parts = m.slice(1).map((part) => part ?? '');
      if (m[1].endsWith('Running ') && m[5] === '.') parts[3] += parts.pop();
      return spans(...parts);
    }
    const result = shell && RESULT.exec(text);
    if (result) return spans(...result.slice(1));
    const ran = RAN.exec(text);
    if (ran && !isProse(ran[2])) return spans(...ran.slice(1));
  }
  const found = ticked(text);
  if (rules || found.some((s) => s.code)) return found;
  const m = SAID.exec(text) ?? PRINTED.exec(text);
  return m && !isProse(m[2]) ? spans(...m.slice(1)) : found;
}

export const withoutTicks = (text, options) => codeSpans(text, options).map((s) => s.text).join('');

// Put it into an element, unless it is there already: that would lose a selection.
const shown = new WeakMap();
export function putText(e, text, options) {
  text = String(text ?? '');
  const parts = codeSpans(text, options);
  const now = JSON.stringify(parts);
  if (shown.get(e) === now) return;
  shown.set(e, now);
  if (!parts.some((s) => s.code)) return void (e.textContent = text);
  e.replaceChildren(...parts.map((s) => {
    if (!s.code) return document.createTextNode(s.text);
    const code = document.createElement('code');
    code.textContent = s.text;
    return code;
  }));
}
