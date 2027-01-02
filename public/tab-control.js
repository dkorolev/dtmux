import { makeDictation, speechOf } from './dictation.js';
import { isStale } from './tab-summary.js';

// Why a tab cannot be given an instruction, and what to do; '' when it can,
// as far as the page knows. The daemon looks at the prompt itself.
// A line that was sent off with the one key goes on all the same.
const NOT_IN_FRONT = 'Go to this tab first.';
export function controlProblem(tab, panes, status) {
  if (!tab || tab.deleting) return 'This tab is closing.';
  if (!tab.active) return NOT_IN_FRONT;
  if (tab.watch) return 'This tab is read-only.';
  if (panes.filter((p) => p.window === tab.id).length !== 1) return 'This needs a tab with a single terminal. Close the other terminals in it first.';
  if (tab.remote) return 'This works in tabs on this computer. Type into this one yourself.';
  if (status?.state === 'ended') return 'The shell in this tab has closed. Open a new tab.';
  return '';
}

// What Preview does with the text of the tab.
const LOCALLY = 'To go back to an agent that just exited, type “Resume the coding agent”. That is prepared on this computer without a model.';
export const disclosure = () => `A local model gets your instruction and the recent text of this terminal. Of a list of saved sessions it gets only how old they are. ${LOCALLY}`;
// The same in short. The rest unfolds below it.
export const inShort = () => 'A local model drafts the line, on this computer.';
// Where the line in the preview is from.
export function origin({ model, resume, own }) {
  if (resume === 'session') return 'prepared on this computer, without a model';
  if (resume === 'list') return 'lists the sessions to choose from, because this tab names none';
  if (own) return `your own words${model ? `, with a note by ${model}` : ''}`;
  return model ? `drafted by ${model}` : 'your own words, because the model changed them';
}

// Before a line that resumes a session: what it goes by.
export const resumeText = ({ resume, exit }) => (resume === 'session' && exit ? `${exit} This resumes the session it named. ` : '');

const INTERRUPTED = { kind: 'error', title: 'Check the terminal', text: 'Interrupted while sending. Some of it may have got there.', terminal: true, keep: true };
const LISTS = {
  session: { kind: 'info', title: 'A list of sessions is open', text: 'Say which one to open, such as “the latest”.' },
  item: { kind: 'info', title: 'A list is open', text: 'Say what to choose, such as “the second one”.' },
};

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};
const put = (e, text) => e.textContent !== text && (e.textContent = text);
const onMac = () => /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? '');
const MAX_INPUT = 2048;
export const LEFT = 'You went to another tab. Preview again.';
// Pressed this soon after a draft appeared, a key or a click (the second of a
// double click, in the same place) was not meant for it.
const KEY_GUARD_MS = 250;
const CLICK_GUARD_MS = 600;
const SLOW_MS = 3000; // from here on the seconds are counted
const LONG_MS = 12_000;
const LOST_MS = 60_000; // the daemon gives up well before that
const PRESSED = { no: 'Nothing pressed', yes: 'Stopped part-way', unknown: 'Not known how far it got' };
const MOST_LOOKS = 3; // plans in a row that only lead to the next one
const PASTED = {
  no: 'Nothing sent',
  yes: 'Pasted, but not submitted',
  unknown: 'Check the terminal',
};
const ticking = (fn) => {
  const timer = setInterval(fn, 250);
  return () => clearInterval(timer);
};

// What to do with a key in one of the two fields: 'preview', 'send', 'line' (a
// new one, which a draft cannot have), or null for the field itself.
export function shortcut(e, { field, mac }) {
  if (e.key !== 'Enter' || e.altKey || e.shiftKey || e.isComposing || e.keyCode === 229) return null;
  if (field === 'request') return e.metaKey !== e.ctrlKey ? 'preview' : null;
  if (e.metaKey || e.ctrlKey) return e.metaKey !== e.ctrlKey && (e.metaKey || !mac) ? 'send' : 'line';
  return 'line';
}

// `onTerminal(tab)` shows its terminal, to type in it.
export function makeTabControl({ send, focus, notice, onTerminal = () => {}, every = ticking, statusOf = () => null, now = Date.now, mac = onMac(), Recognition = speechOf(), lang = globalThis.navigator?.language || 'en-US' }) {
  let current; // the dialog: { dialog, form }
  let sequence = 0;
  let offline = false;
  const forms = new Set(); // the dialog's, and one for each split tab
  // What was typed for a tab and not sent, by its long id, for as long as the
  // page is open: { instruction, line,
  // original, to }, `to` who the line was for.
  const unsent = new Map();

  function available(tab, state) {
    return tab?.active && !tab.watch && !tab.deleting && !tab.remote &&
      state.panes.filter((p) => p.window === tab.id).length === 1;
  }
  // The field of a split view is where to ask, for now. The dialog has no entry.
  const menuItems = () => [];
  const inlineOf = (tab) => [...forms].find((form) => form.inline && form.uid === tab?.uid);
  // Open the dialog, or say why not. A split tab has its own field.
  function ask(tab, state) {
    const inline = inlineOf(tab);
    if (inline) return inline.focus();
    const problem = controlProblem(tab, state?.panes ?? [], statusOf(tab));
    if (problem) notice(problem);
    else open(tab);
  }
  function sync(state) {
    offline = false;
    for (const form of forms) {
      const tab = state.windows.find((w) => w.id === form.tab.id && w.uid === form.uid);
      if (form.inline) form.sync(tab, controlProblem(tab, state.panes, statusOf(tab)));
      else if (available(tab, state)) form.sync(tab, '');
      else {
        const sending = form.sending();
        close();
        if (!sending) notice('The tab changed, so nothing was sent. Start again to make a new preview.');
      }
    }
  }
  // Its status came: the shell in it may have closed.
  function refresh(tab, state) {
    for (const form of forms) if (form.uid === tab.uid) form.sync(tab, form.inline ? controlProblem(tab, state?.panes ?? [], statusOf(tab)) : '');
  }
  function close() {
    if (!current) return;
    const { dialog, form } = current;
    current = null;
    if (form.sending()) notice(`${INTERRUPTED.title}. ${INTERRUPTED.text}`, 'error');
    form.dispose();
    dialog.close();
    dialog.remove();
    focus();
  }
  // Another tab is asked for, or the connection is gone: no draft is good for
  // sending any more. What was typed stays.
  function suspend(reason, { lost = false } = {}) {
    close();
    offline ||= lost;
    for (const form of forms) form.suspend(reason, { lost });
  }
  function onMessage(msg) {
    for (const form of forms) if (form.receive(msg)) return;
  }

  // The two fields and their buttons, in the dialog or in a split tab. Between
  // them is one place that says what is going on, or how it went.
  function makeForm(first, { inline, onDone, leave = () => {} }) {
    let tab = first;
    const root = el(inline ? 'section' : 'div', `composer${inline ? ' inline' : ''}`);
    if (inline) root.setAttribute('aria-label', 'Give an instruction');
    const field = (caption, placeholder) => {
      const label = el('label');
      const name = el('span', '', caption);
      const input = el('textarea');
      input.rows = 2;
      input.placeholder = placeholder;
      input.maxLength = MAX_INPUT;
      input.spellcheck = false;
      input.autocomplete = 'off';
      label.append(name, input);
      return { label, name, input };
    };
    const request = field('Instruction', 'What should happen in this tab? Enter starts a new line.');
    const preview = field('Preview', '');
    const key = mac ? '⌘ Enter' : 'Ctrl+Enter';
    const what = el('p', 'what');
    const more = el('details', 'what');
    const [moreShort, moreText] = [el('summary'), el('p')];
    more.append(moreShort, moreText);
    const hint = el('span', 'keys');
    const status = el('div', 'outcome');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const [statusTitle, statusText] = [el('strong'), el('span')];
    status.append(statusTitle, statusText);
    const show = el('button', '', 'Show terminal');
    const callout = el('div', 'callout');
    // In a split tab the room of the box is always there, so that nothing below
    // it moves when it has something to say. Until then it says what the keys do.
    const idle = el('span', 'idle');
    callout.append(status, idle, show);
    const consent = el('div', 'consent');
    const consentText = el('p');
    const consentRow = el('div', 'buttons');
    const [refuse, allow] = [el('button', '', 'Do not use it'), el('button', '', 'Allow and listen')];
    consentRow.append(refuse, allow);
    consent.append(consentText, consentRow);
    consent.hidden = true;
    // What is pressed, where no line can be typed. It has the focus for a key
    // that approves it.
    const steps = el('div', 'steps');
    steps.tabIndex = 0;
    steps.setAttribute('role', 'group');
    const [stepsTitle, stepsAbout, stepsKeys] = [el('strong'), el('p'), el('div', 'press')];
    steps.append(stepsTitle, stepsKeys, stepsAbout);
    const buttons = el('div', 'buttons');
    const mic = el('button', 'mic', 'Dictate');
    const newer = el('button', '', 'Use the new draft');
    const cancel = el('button', '', 'Cancel');
    // The seconds are for the eyes. Read out, they would never end.
    const withTime = () => {
      const button = el('button', 'primary');
      const [label, time] = [el('span'), el('span', 'time')];
      time.setAttribute('aria-hidden', 'true');
      button.append(label, time);
      return { button, label, time };
    };
    const [asking, giving] = [withTime(), withTime()];
    const [generate, submit] = [asking.button, giving.button];
    if (Recognition) buttons.append(mic);
    buttons.append(hint, newer, cancel, generate, submit);
    // The buttons stay below what scrolls, so they never cover it.
    const fields = el('div', 'fields');
    fields.append(request.label, consent, preview.label, steps, what, more);
    root.append(fields, callout, buttons);
    for (const b of [mic, newer, cancel, generate, submit, refuse, allow, show]) b.type = 'button';

    // 'write', 'drafting', 'review', 'sending', or 'stale': a line that was
    // drafted and may be edited, but needs another preview before it can go.
    let phase = 'write';
    let id = null;
    let ticket = null;
    let original = null; // the line as it was drafted
    let to = ''; // the program that it is for
    let other = null; // { text, about, from }: a line to choose instead of the one shown
    let shownAt = 0;
    let about = '';
    // { kind: 'busy', 'info', 'ok', 'warn' or 'error', title, text, terminal,
    // keep }. `terminal`: that is where to go on. `keep`: it says more than why
    // nothing can be previewed now.
    let message = null;
    let said = 0; // how often there was an answer, to show that it is a new one
    let since = 0; // when the present wait began
    let stopTicking = null;
    let asked = null; // the model that is drafting
    let stoppedAt = -Infinity;
    let straight = false; // the draft that is asked for goes out as soon as it is there
    let unseen = false; // and has no field of its own on its way
    const choiceNow = () => (isStale(statusOf(tab)) ? null : statusOf(tab)?.choice ?? null);
    let choice = choiceNow(); // the agent shows a list, as its status says
    // Keys to press instead of a line to type, as they were approved: { title,
    // about, question, keys, again }.
    let plan = null;
    let looks = 0;
    let voice = ''; // what dictation is doing, ahead of any message
    let problem = '';
    let disposed = false;

    const saved = unsent.get(tab.uid);
    if (saved) {
      request.input.value = saved.instruction;
      if (saved.line !== null) {
        preview.input.value = saved.line;
        ({ original, to } = saved);
        phase = 'stale';
        message = { kind: 'info', title: 'Not sent yet', text: 'Preview again before you send this line.' };
      }
    }
    const hasLine = () => original !== null;
    // While it listens or asks, more words can come: nothing can be previewed or
    // sent, and nothing waits for it to end.
    const speaking = () => Boolean(dictation) && dictation.state() !== 'idle';
    function save() {
      const instruction = request.input.value;
      if (instruction || hasLine()) unsent.set(tab.uid, { instruction, line: hasLine() ? preview.input.value : null, original, to });
      else unsent.delete(tab.uid);
    }
    const flaw = () => (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(preview.input.value) ? 'Use one line of plain text.' : !preview.input.value.trim() ? 'The line is empty.' : '');

    // As tall as its text, up to a limit from which on it scrolls.
    function grow() {
      const top = fields.scrollTop;
      const room = inline ? root.parentElement?.clientHeight || Infinity : globalThis.innerHeight;
      for (const { label, input } of [request, preview]) {
        if (label.hidden) continue;
        const most = Math.max(62, Math.min(inline ? 168 : 320, Math.round(room * 0.3)));
        const at = input.scrollTop;
        input.style.height = 'auto';
        const need = input.scrollHeight + 2; // its borders
        input.style.height = `${Math.min(need, most)}px`;
        input.style.overflowY = need > most ? 'auto' : 'hidden';
        input.scrollTop = at;
      }
      fields.scrollTop = top;
      // The one that is typed in stays in sight.
      const typed = [request, preview].find(({ input }) => input === document.activeElement);
      if (!typed) return;
      const [box, mine] = [fields, typed.input].map((e) => e.getBoundingClientRect());
      if (mine.bottom > box.bottom) fields.scrollTop += Math.min(mine.bottom - box.bottom + 4, mine.top - box.top);
      else if (mine.top < box.top) fields.scrollTop -= box.top - mine.top + 4;
    }
    // What there is to say now, the most important first.
    function noteOf() {
      if (speaking()) {
        const asks = dictation.state() === 'asking';
        return { kind: 'info', title: voice || (asks ? 'Allow dictation, or do not use it' : 'Starting dictation…'), text: asks ? '' : 'Stop dictation and review the text. Then you can preview it.' };
      }
      if (phase === 'drafting') {
        const long = now() - since >= LONG_MS ? ' This takes longer than usual. You can cancel it.' : '';
        return { kind: 'busy', title: asked ? `${asked} is drafting the line` : 'Looking at the terminal', text: `Nothing is sent to it yet.${long}` };
      }
      if (phase === 'sending') return plan ? { kind: 'busy', title: `Pressing keys in ${tab.name}`, text: 'Each step is checked on the screen.' } : { kind: 'busy', title: `Sending to ${tab.name}`, text: '' };
      if (message?.keep) return message;
      if (offline) return { kind: 'warn', title: 'Not connected to dtmux', text: 'What you typed stays here.' };
      if (problem) return { kind: 'warn', title: 'Preview blocked', text: problem };
      if (!message && phase === 'write' && LISTS[choice] && !tab.remote) return LISTS[choice];
      if (phase === 'review' && !plan && flaw()) return { kind: 'warn', title: 'Not ready to send', text: flaw() };
      return message;
    }
    function render() {
      const drafting = phase === 'drafting';
      const sending = phase === 'sending';
      const reviewing = phase === 'review' || sending;
      const note = noteOf();
      root.setAttribute('aria-busy', String(drafting || sending));
      request.input.readOnly = sending;
      preview.input.readOnly = sending || drafting;
      preview.label.hidden = !hasLine() || unseen;
      submit.hidden = !reviewing;
      submit.disabled = speaking() || phase !== 'review' || !ticket || (!plan && Boolean(flaw()));
      generate.hidden = reviewing;
      generate.disabled = speaking() || drafting || Boolean(problem) || offline || !request.input.value.trim();
      put(asking.label, drafting ? (asked ? 'Thinking…' : 'Checking…') : phase === 'stale' ? 'Preview again' : 'Preview');
      put(giving.label, sending ? (plan ? 'Pressing…' : 'Sending…') : plan ? 'Send keys' : 'Paste + Enter');
      steps.hidden = !reviewing || !plan;
      const waited = now() - since;
      for (const [{ button, time }, on] of [[asking, drafting], [giving, sending]]) {
        button.classList.toggle('busy', on);
        put(time, on && waited >= SLOW_MS ? ` ${Math.floor(waited / 1000)}s` : '');
      }
      newer.hidden = phase !== 'review' || !other;
      put(newer, other?.mine ? 'Use my edited line' : 'Use the new draft');
      cancel.hidden = (sending && !plan) || (inline && phase === 'write');
      put(cancel, sending ? 'Stop' : inline && !drafting ? 'Discard' : 'Cancel');
      put(what, reviewing && !unseen ? about.trim() : '');
      more.hidden = inline || drafting || reviewing;
      put(moreShort, inShort());
      put(moreText, disclosure());
      callout.hidden = !note && !inline;
      callout.dataset.kind = note?.kind ?? 'idle';
      put(idle, note ? '' : `${key} drafts the line and sends it. Preview shows it first.`);
      callout.title = note ? '' : disclosure();
      callout.dataset.said = String(said % 2);
      status.setAttribute('aria-live', note?.kind === 'error' ? 'assertive' : 'polite');
      put(statusTitle, !note ? '' : /[.…]$/.test(note.title) ? note.title : `${note.title}.`);
      put(statusText, note?.text ? ` ${note.text}` : '');
      show.hidden = !note?.terminal;
      put(hint, drafting ? 'Esc cancels' : sending || problem || offline ? '' : key);
      hint.title = reviewing ? (plan ? `${key} presses these keys` : `${key} in the preview pastes it and presses Enter`) : `${key} drafts it and sends it. The button only previews`;
      grow();
    }
    // The answer to a click or a key, also when it is the same as before.
    function answer(note = message) {
      message = note;
      said++;
      render();
    }
    function set(next, note = null) {
      phase = next;
      if (next !== 'sending') unseen = false;
      message = note;
      said++;
      stopTicking?.();
      stopTicking = null;
      if (next === 'drafting' || next === 'sending') {
        since = now();
        asked = null;
        stopTicking = every(tick);
      }
      save();
      render();
    }
    function tick() {
      if (now() - since < LOST_MS) return render();
      const sending = phase === 'sending';
      drop();
      set(hasLine() ? 'stale' : 'write', sending
        ? { kind: 'error', title: PASTED.unknown, text: 'There was no answer in time. The text may be in the tab.', terminal: true, keep: true }
        : { kind: 'error', title: 'Preview timed out', text: 'Nothing was sent to the terminal. Try again.' });
    }
    // The daemon forgets the draft, and so does its ticket.
    function drop() {
      if (id !== null) send({ t: 'tab-control', action: 'cancel', id });
      id = ticket = other = plan = null;
    }
    // With the one key it was sent off to be done: drafted, and typed into its
    // tab, whichever tab is looked at meanwhile. Only a lost connection ends that.
    const away = () => straight && !plan && (phase === 'drafting' || phase === 'sending');
    function suspend(reason, { lost = false } = {}) {
      dictation?.abort();
      if (away() && !lost) return render();
      if (phase === 'sending') {
        drop(); // the daemon stops where it is
        set('stale', INTERRUPTED);
      } else if (phase === 'drafting' || phase === 'review') {
        const title = phase === 'review' ? 'Nothing sent' : 'Preview stopped';
        drop();
        set(hasLine() ? 'stale' : 'write', { kind: 'warn', title, text: reason });
      } else render();
    }
    // Ends the wait for a draft, if there is one, or the keys that go out.
    function stop() {
      if (phase === 'sending' && plan) {
        drop();
        stoppedAt = now();
        set('write', { kind: 'warn', title: 'Stopped', text: 'Some keys may have been pressed already. Preview again to go on from what it shows now.', keep: true });
        request.input.focus();
        return true;
      }
      if (phase !== 'drafting') return false;
      drop();
      stoppedAt = now();
      set(hasLine() ? 'stale' : 'write', { kind: 'info', title: 'Preview cancelled', text: 'Nothing was sent to the terminal.' });
      request.input.focus();
      return true;
    }

    // `direct`: what comes of it goes out at once. Until it is there, it can be stopped.
    function ask_(more_ = false, direct = false) {
      if (more_ !== true) looks = 0;
      if (phase === 'drafting' || phase === 'sending') return;
      if (speaking() || problem || offline) return answer();
      if (!request.input.value.trim()) return answer({ kind: 'warn', title: 'Nothing to preview', text: 'Write an instruction first.' });
      for (const other of forms) if (other !== form) other.suspend('Another tab was previewed since. Preview again.');
      const go = direct === true;
      drop();
      id = ++sequence;
      more.open = false;
      if (document.activeElement === generate) request.input.focus(); // it is disabled now
      set('drafting');
      straight = direct;
      send({ t: 'tab-control', action: 'preview', id, w: tab.id, uid: tab.uid, instruction: request.input.value, ...(go ? { go } : {}) });
    }
    function send_(guard) {
      if (phase === 'drafting' || phase === 'sending') return;
      const go = straight && !plan && guard === 0; // on its way by the one key
      if (speaking() || offline || (problem && !(go && problem === NOT_IN_FRONT))) return answer();
      if (phase !== 'review' || !ticket) return answer({ kind: 'warn', title: 'Nothing sent', text: 'Preview again before you send this line.' });
      if (!plan && flaw()) return answer();
      if (now() - shownAt < guard) return answer({ kind: 'warn', title: 'Not sent yet', text: 'The draft had only just appeared. Read it, then press again.' });
      const [mine, once] = [id, ticket];
      ticket = null;
      if (document.activeElement === submit) (plan ? steps : preview.input).focus();
      set('sending');
      send(plan ? { t: 'tab-control', action: 'press', id: mine, ticket: once } : { t: 'tab-control', action: 'send', id: mine, ticket: once, input: preview.input.value });
    }
    function receive(msg) {
      if (id === null || id !== msg.id) return false;
      if (msg.t === 'tab-control-model') {
        if (phase !== 'drafting') return true;
        asked = msg.model;
        render();
      } else if (msg.ran) {
        const { title, again, keys, program } = plan;
        const pressed = `Pressed ${keys.join(', ')} in ${program}`;
        const what_ = title.startsWith('Press ') ? '' : ` ${title}.`;
        const had = root.contains(document.activeElement);
        id = plan = null;
        // To leave an agent: only what was seen of it counts.
        if (msg.left !== undefined) {
          if (msg.left) request.input.value = '';
          set('write', { kind: msg.left ? 'ok' : 'warn', title: msg.left ? `${program} exited` : `${program} did not exit`, text: msg.now, keep: true });
          if (inline && had) request.input.focus();
          if (msg.left) onDone?.(msg.now);
          return true;
        }
        // It led to where the rest can be seen. That is looked at right away,
        // and has to be approved, too.
        if (msg.again && again && ++looks < MOST_LOOKS) {
          set('write');
          ask_(true);
          return true;
        }
        const now_ = msg.now ? ` The terminal says: ${msg.now}` : '';
        if (msg.outcome === 'same') set('write', { kind: 'warn', title: `${pressed}, but no change was seen`, text: `${what_.trim()}${now_} Preview again, or say it in another way.` });
        else {
          request.input.value = '';
          set('write', { kind: 'ok', title: pressed, text: `${what_} ${msg.closed ? 'The list closed.' : 'The screen changed.'}${now_}`.trim() });
          onDone?.(`${pressed}.${what_} ${msg.closed ? 'The list closed.' : 'The screen changed.'}`);
        }
        if (inline && had) request.input.focus();
      } else if (msg.sent) {
        id = original = null;
        const gone = preview.input.value;
        request.input.value = preview.input.value = '';
        const had = root.contains(document.activeElement);
        const line = unseen ? gone : '';
        set('write', { kind: 'ok', title: `Sent to ${tab.name}`, text: line ? `Pasted ${line.length > 120 ? `${line.slice(0, 119)}…` : line} and pressed Enter.` : 'Pasted, and pressed Enter.', keep: Boolean(problem) }); // for who comes back to the tab
        if (inline && had) request.input.focus();
        onDone?.(`Sent to ${tab.name}. Pasted, and pressed Enter.`);
      } else if (msg.error) {
        const sending = phase === 'sending';
        const got = PASTED[msg.pasted] ? msg.pasted : 'unknown';
        id = ticket = null;
        // The cursor can be below the list, which is then no more than "no prompt".
        const terminal = ['prompt', 'busy'].includes(msg.code);
        const keys = plan;
        plan = null;
        set(hasLine() ? 'stale' : 'write', keys && sending
          ? { kind: 'error', title: PRESSED[msg.pressed] ?? PRESSED.unknown, text: `${msg.error}${/again/i.test(msg.error) ? '' : ' Preview again to go on from what it shows now.'}`, keep: msg.pressed !== 'no' }
          : msg.code === 'ask' ? { kind: 'info', title: 'Say a bit more', text: msg.error }
          : sending
          ? { kind: 'error', title: PASTED[got], text: msg.error, terminal: terminal || got !== 'no', keep: got !== 'no' }
          : { kind: msg.asked ? 'error' : 'warn', title: msg.asked ? 'Preview failed. Nothing sent to terminal' : 'Preview blocked', text: msg.error, terminal });
        if (msg.code === 'ask') request.input.focus();
      } else if (msg.plan) {
        ({ ticket } = msg);
        plan = { ...msg.plan, program: msg.program };
        original = null; // there is nowhere to type a line
        preview.input.value = '';
        put(stepsTitle, plan.title);
        put(stepsAbout, [plan.question && `Asked: ${plan.question}`, plan.about, msg.model && `planned by ${msg.model}`].filter(Boolean).join(' · '));
        stepsKeys.textContent = '';
        stepsKeys.append(...plan.keys.map((k) => el('kbd', '', k)));
        steps.setAttribute('aria-label', `${plan.title}. ${stepsAbout.textContent}. Keys: ${plan.keys.join(', then ')}`);
        shownAt = now();
        const here = !inline || root.contains(document.activeElement) || document.activeElement === document.body;
        set('review', { kind: 'info', title: 'Ready to press', text: 'Nothing is pressed yet.' });
        if (here) steps.focus();
        if (straight) send_(0);
        grow();
      } else {
        // An edited line is the user's: a newer draft for the same program does
        // not take its place. For another program it would be the wrong one.
        const recipient = `${msg.agent ? 'agent' : 'shell'} ${msg.program}`;
        const mine = hasLine() && preview.input.value !== original && preview.input.value !== msg.input ? { text: preview.input.value, about: '', from: 'your edited line', mine: true } : null;
        const drafted = { text: msg.input, about: resumeText(msg), from: origin(msg) };
        const same = to === recipient;
        const use = (line, instead) => {
          preview.input.value = line.text;
          ({ about } = line);
          other = instead;
          preview.name.textContent = `${msg.agent ? 'Message to' : 'Command for'} ${msg.program} · ${line.from}`;
        };
        ticket = msg.ticket;
        original = msg.input;
        to = recipient;
        if (mine && same) use(mine, drafted);
        else use(drafted, mine);
        swap = () => {
          if (phase !== 'review' || !other) return;
          const now_ = other.mine ? drafted : { ...mine, text: preview.input.value };
          use(other, now_);
          set('review');
          preview.input.focus();
        };
        shownAt = now();
        const here = !inline || root.contains(document.activeElement) || document.activeElement === document.body;
        // Only a line that was drafted just now goes by itself, and not one that
        // cannot go as it is.
        const direct = straight && !mine && !flaw();
        set('review', {
          kind: 'info', title: 'Ready to review',
          text: !mine ? 'Nothing is sent yet.' : same ? 'Your edited line was kept.' : 'Another program is there now, so this is a new draft.',
        });
        if (direct) {
          unseen = inline;
          send_(0);
          if (phase !== 'sending') {
            unseen = false; // it did not go, so it is there to look at
            render();
          }
        } else if (here) preview.input.focus();
        grow();
      }
      return true;
    }

    let swap = null;
    newer.addEventListener('click', () => swap?.());

    const changed = () => {
      // Another request: the line was not for this one.
      if (phase !== 'write') {
        drop();
        original = null;
        preview.input.value = '';
      }
      set('write');
    };
    request.input.addEventListener('input', changed);
    preview.input.addEventListener('input', () => {
      if (phase === 'review') message = null;
      shownAt = -Infinity; // it was read
      save();
      render();
    });
    for (const [name, { input }] of [['request', request], ['preview', preview]]) {
      input.addEventListener('keydown', (e) => {
        const act = shortcut(e, { field: name, mac });
        if (!act) return;
        e.preventDefault();
        if (e.repeat) return;
        if (phase === 'sending' || (phase === 'drafting' && act === 'line')) return;
        if (act === 'preview' && phase === 'review' && plan) send_(KEY_GUARD_MS);
        else if (act === 'preview') ask_(false, true);
        else if (act === 'send') send_(KEY_GUARD_MS);
        else answer({ kind: 'warn', title: 'Nothing sent', text: phase === 'review' ? `Press ${key} to paste the line and press Enter.` : 'Preview again before you send this line.' });
      });
    }
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.isComposing || (phase !== 'drafting' && !(phase === 'sending' && plan) && !e.repeat)) return;
      e.preventDefault(); // it does not close the dialog, too
      stop();
    });
    show.addEventListener('click', () => {
      const shown = tab;
      leave();
      onTerminal(shown);
    });
    // Keys are for the form alone, not for the page or the terminal by it.
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut']) root.addEventListener(type, (e) => e.stopPropagation());
    steps.addEventListener('keydown', (e) => {
      if (shortcut(e, { field: 'preview', mac }) === 'send') {
        e.preventDefault();
        if (!e.repeat && phase === 'review') send_(KEY_GUARD_MS);
      } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && phase === 'review') request.input.focus(); // the letter goes there
    });
    generate.addEventListener('click', () => ask_());
    submit.addEventListener('click', () => send_(CLICK_GUARD_MS));
    cancel.addEventListener('click', () => {
      // The second click of a double click is not for what the button is now.
      if (stop() || phase === 'sending' || now() - stoppedAt < CLICK_GUARD_MS) return;
      if (!inline) {
        discard();
        return onDone?.('');
      }
      drop();
      original = null;
      set('write', { kind: 'info', title: 'Draft discarded', text: 'Nothing was sent.' });
      request.input.focus();
    });
    function discard() {
      drop();
      original = null;
      request.input.value = preview.input.value = '';
      phase = 'write';
      save();
    }

    // Adds text where the cursor is, or at the end, as if it was typed.
    function insert(text, { end = false } = {}) {
      if (!text || phase === 'sending') return;
      const { input } = request;
      const [from, to] = end ? [input.value.length, input.value.length] : [input.selectionStart, input.selectionEnd];
      const before = input.value.slice(0, from);
      const add = end && before && !/\s$/.test(before) ? ` ${text}` : text;
      const room = MAX_INPUT - (input.value.length - (to - from));
      input.value = before + add.slice(0, room) + input.value.slice(to);
      const at = from + Math.min(add.length, room);
      input.setSelectionRange(at, at);
      changed();
      if (add.length > room) {
        answer({ kind: 'warn', title: 'Cut off', text: `An instruction has at most ${MAX_INPUT} characters.` });
      }
    }
    const dictation = Recognition && makeDictation({
      Recognition, lang,
      onText: (words) => insert(words, { end: true }),
      onState(state, detail) {
        if (disposed) return;
        const on = state === 'listening' || state === 'stopping';
        consent.hidden = state !== 'asking';
        consentText.textContent = state === 'asking' ? detail : '';
        mic.textContent = state === 'listening' ? 'Stop' : 'Dictate';
        mic.disabled = state === 'stopping' || state === 'checking';
        mic.setAttribute('aria-pressed', String(on));
        mic.classList.toggle('on', on);
        voice = state === 'stopping' ? 'Writing down the last words…' : !on ? '' : detail ? `Hearing: ${detail}` : 'Listening. The words are added to the instruction.';
        if (state === 'idle' && detail) message = { kind: 'warn', title: 'Dictation stopped', text: detail };
        render();
      },
    });
    mic.title = 'Speak the instruction. Nothing is previewed or sent by itself.';
    mic.setAttribute('aria-pressed', 'false');
    mic.addEventListener('click', () => {
      if (dictation.state() === 'listening') dictation.stop();
      else if (dictation.state() === 'asking') dictation.abort();
      else if (phase !== 'sending') {
        // A draft of what was there before is not good for sending any more, and
        // one that is still to come is not waited for.
        if (phase === 'review' || phase === 'drafting') {
          drop();
          set(hasLine() ? 'stale' : 'write');
        }
        dictation.start();
      }
      request.input.focus();
    });
    allow.addEventListener('click', () => {
      dictation.allow();
      request.input.focus();
    });
    refuse.addEventListener('click', () => {
      dictation.abort();
      request.input.focus();
    });

    const form = {
      el: root,
      inline,
      get uid() { return tab.uid; },
      get tab() { return tab; },
      sending: () => phase === 'sending',
      receive, suspend, insert, grow, stop,
      quiet: () => dictation?.abort(),
      sync(next, why) {
        if (next) tab = next; // tmux names a tab after its program
        problem = why;
        if (phase === 'sending') return render(); // the daemon says how it went
        if (problem) suspend(tab.active ? problem : LEFT);
        if (!problem && choiceNow() !== choice) {
          choice = choiceNow();
          // It opened, or closed, since the terminal was looked at for this.
          if ((phase === 'review' && Boolean(choice) !== Boolean(plan)) || (phase === 'drafting' && choice && asked)) return suspend(choice ? 'A list opened in the terminal. Preview again.' : 'The list in the terminal closed. Preview again.');
          render();
        } else if (!problem) render();
      },
      focus() {
        if (root.contains(document.activeElement)) return;
        (phase === 'review' && plan ? steps : (phase === 'review' ? preview : request).input).focus({ preventScroll: true });
        grow();
      },
      dispose() {
        if (disposed) return;
        dictation?.abort();
        disposed = true;
        stopTicking?.();
        save();
        drop();
        forms.delete(form);
      },
    };
    forms.add(form);
    render();
    return form;
  }

  function open(tab) {
    close();
    const dialog = el('dialog', 'tab-control');
    dialog.setAttribute('aria-labelledby', 'tab-control-title');
    const title = el('strong');
    title.id = 'tab-control-title';
    const form = makeForm(tab, {
      inline: false,
      leave: close,
      onDone(said) {
        close();
        if (said) notice(said);
      },
    });
    const showName = () => (title.textContent = `Instruction for ${form.tab.name}`);
    const { sync: syncForm } = form;
    form.sync = (...args) => {
      syncForm(...args);
      showName();
    };
    showName();
    dialog.append(title, form.el);
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut']) dialog.addEventListener(type, (e) => e.stopPropagation());
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!form.sending() && !form.stop()) close();
    });
    current = { dialog, form };
    document.body.append(dialog);
    dialog.showModal();
    form.grow();
    form.focus();
  }
  // The field of a split tab. The caller puts its `el` on the page and calls
  // `dispose` when the tab is not split any more.
  function inline(tab, state) {
    const form = makeForm(tab, { inline: true });
    form.sync(tab, controlProblem(tab, state?.panes ?? [], statusOf(tab)));
    return form;
  }
  // The page is out of sight: nobody sees that it listens.
  globalThis.document?.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'hidden') for (const form of forms) form.quiet();
  });
  // Its view is changed from elsewhere. Not while something is going out: that
  // would stop it half-way. The dialog of a tab that gets a field of its own closes,
  // and what is typed in it goes there.
  const sending = (uid) => [...forms].some((form) => form.uid === uid && form.sending());
  function leave(uid) {
    if (current?.form.uid !== uid) return false;
    close();
    return true;
  }
  return { sending, leave, menuItems, ask, onMessage, sync, refresh, suspend, close, inline, isOpen: () => Boolean(current) };
}
