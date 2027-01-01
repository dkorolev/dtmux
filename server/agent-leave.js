// "Leave Claude Code and go back to the shell": told by fixed words, without a
// model, and never passed on to the agent, which cannot do it. The way out is /exit at
// its empty prompt. Where it is at work or shows no prompt, it is Ctrl+C, at most
// twice. Both are previewed. Nothing goes in once the agent is gone, for then
// it would be the shell that gets it.
import { setTimeout as delay } from 'node:timers/promises';
import { KeyStop } from './key-run.js';
import { offeredCommands } from './screen-text.js';

const EXIT = '/exit';
export const LEAVES = ['Claude Code', 'Codex'];
const LISTED_MS = 1500; // for the agent to show that it knows the command
const GONE_MS = 8000; // it may have things to save
const BETWEEN_MS = 250; // agents want the second Ctrl+C within a second
const TRIES = 12;

const SHELL = '(?:(?:the |my )?(?:shell|command line|terminal|prompt)(?: prompt)?|zsh|bash)';
const BACK = `(?:go|get|return|take me|bring me|drop me|put me)(?: back)?(?: in)? ?to ${SHELL}`;
const DONE = `(?:(?:(?:(?:the|my|our|your|this|all) )+(?:work|task|job)s? (?:is|are) (?:all )?(?:done|finished|completed?)|(?:i am|i['’]m|we are|we['’]re) (?:all )?(?:done|finished)|(?:that is|that['’]s) (?:all|it)|(?:all )?done|thanks|thank you)(?: (?:now|here|for now|for today))?[.,;!]+ (?:so |and )?)*`;
const POLITE = `(?:(?:please|now|ok(?:ay)?|just|go ahead and|let['’]?s|(?<asks>can|could|would|will) you|i want (?:you )?to|i['’]?d like (?:you )?to|i would like (?:you )?to|you can(?: now)?)[ ,]+)*`;
const AGENT = `(?:(?:the|this|my|that) )?(?:(?:running|current|coding|ai) )*(?:(?<name>claude(?: code)?|codex)(?: cli)?|agent)(?: (?:session|cli|program))?`;
const VERB = '(?:(?<force>force[- ](?:quit|close|exit)|interrupt and (?:quit|close|exit|leave))|leave|quit|exit|close|end|shut down|get out of)';
const TAIL = `(?:,? (?:and |then |and then )?${BACK}|,? so(?: that)? ${SHELL} is (?:back|free|there)(?: again)?|,? so(?: that)? i(?:['’]m| am| can be| get) back (?:in|at|to) ${SHELL}| (?:in|from) this (?:tab|terminal)| here| now|,? please| again|,? for me|,? (?<keys>(?:with|using|by pressing) (?:control|ctrl)[ +-]?c(?: twice)?))*`;
const ASKED = new RegExp(`^${DONE}${POLITE}(?:${VERB} ${AGENT}|(?<bare>exit|quit|(?:go|get|return|take me|bring me)(?: back)? to (?:the |my )?(?:shell|command line)))${TAIL}[ .!]*(?<mark>\\?)?[ .!]*$`, 'i');

// -> { agent, force, bare, exact } or undefined. `agent`: the one it names, or null.
// `force`: with Ctrl+C. `bare`: it does not say what to leave, so in another
// program it can mean that one. `exact`: it is the command itself, so nothing else
// is done instead.
export function leaveAsked(instruction) {
  if (String(instruction).trim() === EXIT) return { agent: null, force: false, bare: false, exact: true };
  const m = ASKED.exec(String(instruction).trim().replace(/\s+/g, ' '))?.groups;
  if (!m || (m.mark && !m.asks)) return undefined;
  const name = m.name?.toLowerCase();
  return { agent: !name ? null : name === 'codex' ? 'Codex' : 'Claude Code', force: Boolean(m.force || m.keys), bare: Boolean(m.bare), exact: false };
}

export function leavePlan(agent, { force, busy }) {
  const title = `Leave ${agent}`;
  if (!force) return {
    kind: 'leave', how: 'command', steps: [{ text: EXIT }, { key: 'enter', count: 1 }], title, again: false,
    about: 'Enter is only pressed once it lists this as a command', ask: `Leave ${agent}? This types ${EXIT} at its prompt and presses Enter.`,
  };
  const stops = busy ? 'This interrupts what it is doing now. ' : '';
  return {
    kind: 'leave', how: 'interrupt', steps: [{ key: 'ctrl+c', count: 2 }], title, again: false,
    about: `${stops}The second one is only pressed if it is still open`, ask: `Leave ${agent} by pressing Control C, up to 2 times? ${stops}`.trim(),
  };
}

// What is in the input box: 'empty', 'exit' (the command, typed and not sent),
// 'draft', or 'none' when none is seen. `isEmpty(row, below, column)`: of a row with
// its colors, as hints are dim. `rows`: the same without them. `y`: of the cursor.
export function composerOf(colored, rows, y, isEmpty) {
  const INPUT = /^[\s│]*[›❯>](?:\s|$)/; // a list below it can have the same mark
  const at = INPUT.test(rows[y] ?? '') ? y : rows.findLastIndex((row) => INPUT.test(row));
  if (at < 0 || rows.slice(at + 1).some((row) => /^\s*(?:[•⏺■∷⎿]|[·✢✳✶✻✽] .*…)/.test(row))) return { composer: 'none', listed: false };
  const mark = /^[\s│]*[›❯>]/.exec(rows[at])[0].length;
  const text = rows[at].slice(mark).replace(/│\s*$/, '').trim();
  if (isEmpty(colored[at] ?? '', colored.slice(at + 1), mark)) return { composer: at === y ? 'empty' : 'none', listed: false };
  if (text !== EXIT || at !== y) return { composer: 'draft', listed: false };
  return { composer: 'exit', listed: offeredCommands(rows, at)?.selected === EXIT };
}

// `see()`: the tab right now, or it throws when that is not the tab any more or this
// was cancelled: { pane, frame, agent, agentPid, atShell, command, composer, listed,
// busy, open }. `open`: a list, a question or a field for a secret. `first`: the
// same as it was previewed. -> { left, said }, `left` only if that was seen.
export async function runLeave(plan, { first, see, keyboard, alive, wait = delay, now = Date.now }) {
  const { agent, agentPid, pane } = first;
  let pressed = 0;
  const stop = (message) => new KeyStop(message, pressed ? 'yes' : 'no');
  async function look() {
    try {
      return await see();
    } catch (err) {
      throw pressed ? new KeyStop(`${err.message} It is not known whether ${agent} exited.`, 'unknown') : stop(err.message);
    }
  }
  const same = (s) => s.pane === pane && s.agent === agent && s.agentPid === agentPid && s.frame.identity === first.frame.identity;
  // -> what was there right before the key, or null when the agent is gone.
  async function press(key, ready, how) {
    for (let i = 0; i < TRIES; i++) {
      const s = await look();
      if (!same(s)) {
        if (pressed && !alive(agentPid)) return null;
        throw stop(`Another program is there now, so nothing ${pressed ? 'more ' : ''}was pressed.`);
      }
      const why = ready(s);
      if (why) throw stop(why);
      const said = await keyboard.press(pane, s.frame, key, how);
      if (said === 'sent') return pressed++, s;
      if (said !== 'stale') throw new KeyStop('It is not known whether a key got through.', 'unknown');
      await wait(30);
    }
    throw stop('The screen kept changing just before the key, so it was not pressed.');
  }
  const changed = 'The screen changed since the preview. Preview again.';

  if (plan.how === 'command') {
    const ready = (s) => (s.open || s.busy || s.composer !== 'empty' ? changed : '');
    await press({ text: EXIT }, ready);
    await wait(BETWEEN_MS); // or it takes Enter for a part of a paste
    const end = now() + LISTED_MS;
    for (;;) {
      const s = await look();
      if (!same(s) || s.open || (s.composer === 'exit' && s.listed)) break;
      if (now() >= end) throw stop(`${EXIT} was typed, but ${agent} does not list it as a command, so Enter was not pressed. Check its prompt.`);
      await wait(50);
    }
    await press({ key: 'Enter' }, (s) => (!s.open && s.composer === 'exit' && s.listed ? '' : `${EXIT} was typed, but something else came up, so Enter was not pressed. Check its prompt.`), { exact: true });
  } else {
    const ready = (s) => (s.open || s.composer === 'draft' ? (pressed ? `${agent} was interrupted and is still open. Something is in its prompt or asked there now, so nothing more was pressed.` : changed) : '');
    // What it shows can move on. Only who gets the key has to stay the same.
    if (await press({ key: 'C-c' }, ready, { still: false })) {
      await wait(BETWEEN_MS);
      await press({ key: 'C-c' }, ready, { still: false });
    }
  }

  for (const end = now() + GONE_MS; ; await wait(150)) {
    const s = await look();
    const gone = !alive(agentPid);
    if (gone && s.atShell) return { left: true, said: `${agent} exited, and ${s.command} is back.` };
    if (gone && !s.atShell && now() >= end) return { left: true, said: `${agent} exited. ${s.agent ?? s.command} is in front now, and not the shell.` };
    if (!gone && same(s) && s.open) return { left: false, said: `${agent} is still open. It asks something now, and that was not answered for you.` };
    if (now() < end) continue;
    if (!same(s)) return { left: false, said: `${agent} is not in front any more, but it still runs.` };
    return { left: false, said: `${agent} is still open.${plan.how === 'command' ? ` To interrupt it with Ctrl+C instead, ask to “force quit ${agent}”.` : ' Look at its status, and preview again.'}` };
  }
}
