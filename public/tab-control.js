import { makeDictation, speechOf } from './dictation.js';

// Why a tab cannot be given an instruction, and what to do; '' when it can,
// as far as the page knows. The daemon looks at the prompt itself.
export function controlProblem(tab, panes, status) {
  if (!tab || tab.deleting) return 'This tab is closing.';
  if (!tab.active) return 'Go to this tab first.';
  if (tab.watch) return 'This tab is read-only.';
  if (panes.filter((p) => p.window === tab.id).length !== 1) return 'This needs a tab with a single terminal. Close the other terminals in it first.';
  if (tab.remote) return 'This works in tabs on this computer. Type into this one yourself.';
  if (status?.state === 'ended') return 'The shell in this tab has closed. Open a new tab.';
  return '';
}

// Independent of the summary view. Editing the request invalidates its draft;
// editing the preview changes exactly what the button will paste.
// What Preview does with the text of the tab.
const LOCALLY = 'To go back to an agent that just exited, type “Resume the coding agent”. That is prepared on this computer without a model.';
export const disclosure = () => `A local model gets your instruction and the recent text of this terminal, and drafts one line for you to review. ${LOCALLY} Nothing is sent yet.`;
// The same in short, where the rest can be unfolded.
export const inShort = () => 'A local model drafts one line from this and recent terminal text.';
// Where the line in the preview is from.
export function origin({ model, resume, own }) {
  if (resume === 'session') return 'prepared on this computer, without a model';
  if (resume === 'list') return 'lists the sessions to choose from, because this tab names none';
  if (own) return `your own words${model ? `, with a note by ${model}` : ''}`;
  return model ? `drafted by ${model}` : 'your own words, because the model changed them';
}

// Before a line that resumes a session: what it goes by.
export const resumeText = ({ resume, exit }) => (resume === 'session' && exit ? `${exit} This resumes the session it named. ` : '');

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};
const put = (e, text) => e.textContent !== text && (e.textContent = text);
const onMac = () => /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? '');
const MAX_INPUT = 2048;
export const LEFT = 'You went to another tab. Preview again before you send this.';
// Pressed this soon after a draft appeared, a key or a click (the second of a
// double click, in the same place) was not meant for it.
const KEY_GUARD_MS = 250;
const CLICK_GUARD_MS = 600;

// What to do with a key in one of the two fields: 'preview', 'send', 'line' (a
// new one, which a draft cannot have), or null for the field itself.
export function shortcut(e, { field, mac }) {
  if (e.key !== 'Enter' || e.altKey || e.shiftKey || e.isComposing || e.keyCode === 229) return null;
  if (field === 'request') return e.metaKey !== e.ctrlKey ? 'preview' : null;
  if (e.metaKey || e.ctrlKey) return e.metaKey !== e.ctrlKey && (e.metaKey || !mac) ? 'send' : 'line';
  return 'line';
}

export function makeTabControl({ send, focus, notice, statusOf = () => null, now = Date.now, mac = onMac(), Recognition = speechOf(), lang = globalThis.navigator?.language || 'en-US' }) {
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
  function menuItems(tab, state) {
    if (!available(tab, state)) return [];
    return [['Ask a model…', 'Preview a command or a message to the coding agent in this tab', () => ask(tab, state)]];
  }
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
    if (form.sending()) notice('Interrupted while sending. The text may be in the tab, so check it before trying again.');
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
    for (const form of forms) form.suspend(reason);
  }
  function onMessage(msg) {
    for (const form of forms) if (form.receive(msg)) return;
  }

  // The two fields and their buttons, in the dialog or in a split tab.
  function makeForm(first, { inline, onDone }) {
    let tab = first;
    const root = el(inline ? 'section' : 'div', `composer${inline ? ' inline' : ''}`);
    if (inline) root.setAttribute('aria-label', 'Give an instruction');
    const field = (caption) => {
      const label = el('label');
      const name = el('span', '', caption);
      const input = el('textarea');
      input.rows = inline ? 2 : 3;
      input.maxLength = MAX_INPUT;
      input.spellcheck = false;
      input.autocomplete = 'off';
      label.append(name, input);
      return { label, name, input };
    };
    const request = field(inline ? 'Instruction' : 'What would you like to do?');
    const preview = field('Preview');
    const key = mac ? '⌘ Enter' : 'Ctrl+Enter';
    const what = el('p', 'what');
    const more = el('details', 'what');
    const moreText = el('p');
    more.append(el('summary', '', 'What is sent'), moreText);
    const hint = el('p', 'keys');
    const status = el('p', 'status');
    status.setAttribute('role', 'status');
    const consent = el('div', 'consent');
    const consentText = el('p');
    const consentRow = el('div', 'buttons');
    const [refuse, allow] = [el('button', '', 'Do not use it'), el('button', '', 'Allow and listen')];
    consentRow.append(refuse, allow);
    consent.append(consentText, consentRow);
    consent.hidden = true;
    const buttons = el('div', 'buttons');
    const mic = el('button', 'mic', 'Dictate');
    const newer = el('button', '', 'Use the new draft');
    const cancel = el('button', '', 'Cancel');
    const generate = el('button', 'primary', 'Preview');
    const submit = el('button', 'primary', 'Paste + Enter');
    if (Recognition) buttons.append(mic);
    buttons.append(newer, cancel, generate, submit);
    // The buttons stay below what scrolls, so they never cover it.
    const fields = el('div', 'fields');
    fields.append(request.label, consent, preview.label, what, more, status, hint);
    root.append(fields, buttons);
    for (const b of [mic, newer, cancel, generate, submit, refuse, allow]) b.type = 'button';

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
    let message = '';
    let problem = '';
    let disposed = false;

    const saved = unsent.get(tab.uid);
    if (saved) {
      request.input.value = saved.instruction;
      if (saved.line !== null) {
        preview.input.value = saved.line;
        ({ original, to } = saved);
        phase = 'stale';
        message = 'Preview again before you send this line.';
      }
    }
    const hasLine = () => original !== null;
    function save() {
      const instruction = request.input.value;
      if (instruction || hasLine()) unsent.set(tab.uid, { instruction, line: hasLine() ? preview.input.value : null, original, to });
      else unsent.delete(tab.uid);
    }
    const flaw = () => (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(preview.input.value) ? 'Use one line of plain text.' : '');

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
    function render() {
      const busy = phase === 'sending';
      const reviewing = phase === 'review' || busy;
      request.input.readOnly = busy;
      preview.input.readOnly = busy || phase === 'drafting';
      preview.label.hidden = !hasLine();
      submit.hidden = !reviewing;
      submit.disabled = phase !== 'review' || !ticket || !preview.input.value.trim() || Boolean(flaw());
      generate.hidden = reviewing;
      generate.textContent = phase === 'stale' ? 'Preview again' : 'Preview';
      generate.disabled = phase === 'drafting' || Boolean(problem) || offline || !request.input.value.trim();
      newer.hidden = phase !== 'review' || !other;
      put(newer, other?.mine ? 'Use my edited line' : 'Use the new draft');
      cancel.hidden = inline && phase === 'write';
      cancel.disabled = busy;
      cancel.textContent = inline && phase !== 'drafting' ? 'Discard draft' : 'Cancel';
      put(what, problem && !reviewing ? problem
        : offline ? 'Not connected to dtmux. What you typed stays here.'
        : reviewing ? `${about}Review this line before sending it to “${tab.name}”.`
        : phase === 'drafting' ? 'Nothing is sent yet.' : inline ? inShort() : disclosure());
      more.hidden = !inline || phase === 'drafting' || reviewing || Boolean(problem) || offline;
      put(moreText, disclosure());
      what.classList.toggle('bad', Boolean(problem) && !reviewing);
      put(status, (phase === 'review' && flaw()) || message);
      hint.textContent = busy || phase === 'drafting' ? '' : reviewing ? `${key} in the preview pastes it and presses Enter.` : `${key} previews. Enter starts a new line.`;
      grow();
    }
    function set(next, text = '') {
      phase = next;
      message = text;
      save();
      render();
    }
    // The daemon forgets the draft, and so does its ticket.
    function drop() {
      if (id !== null) send({ t: 'tab-control', action: 'cancel', id });
      id = ticket = other = null;
    }
    function suspend(reason) {
      dictation?.abort();
      if (phase === 'sending') {
        drop(); // the daemon stops where it is
        set('stale', 'Interrupted while sending. The text may be in the tab, so check it before trying again.');
      } else if (phase === 'drafting' || phase === 'review') {
        drop();
        set(hasLine() ? 'stale' : 'write', reason);
      } else render();
    }

    function ask_() {
      if (phase === 'drafting' || phase === 'sending' || problem || offline || !request.input.value.trim()) return;
      dictation?.abort();
      for (const other of forms) if (other !== form) other.suspend('Another tab was previewed since. Preview again.');
      drop();
      id = ++sequence;
      set('drafting', 'Preparing a preview…');
      send({ t: 'tab-control', action: 'preview', id, w: tab.id, uid: tab.uid, instruction: request.input.value });
    }
    function send_(guard) {
      if (submit.disabled || phase !== 'review' || !ticket) return;
      if (now() - shownAt < guard) {
        message = 'Not sent, because the draft had only just appeared. Read it, then press again.';
        return render();
      }
      const [mine, once] = [id, ticket];
      ticket = null;
      dictation?.abort();
      set('sending', 'Sending…');
      send({ t: 'tab-control', action: 'send', id: mine, ticket: once, input: preview.input.value });
    }
    function receive(msg) {
      if (id === null || id !== msg.id) return false;
      if (msg.sent) {
        id = original = null;
        request.input.value = preview.input.value = '';
        const said = `Pasted into ${tab.name}, and pressed Enter.`;
        const had = root.contains(document.activeElement);
        set('write', said);
        if (inline && had) request.input.focus();
        onDone?.(said);
      } else if (msg.error) {
        id = ticket = null;
        set(hasLine() ? 'stale' : 'write', msg.error);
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
        set('review', !mine ? '' : same ? 'Your edited line was kept.' : 'Another program is there now, so this is a new draft.');
        if (here) preview.input.focus();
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
      set('write', message && phase === 'write' && listening() ? message : '');
    };
    const listening = () => Boolean(dictation) && dictation.state() !== 'idle';
    request.input.addEventListener('input', changed);
    preview.input.addEventListener('input', () => {
      if (phase === 'review') message = '';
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
        if (act === 'preview') ask_();
        else if (act === 'send') send_(KEY_GUARD_MS);
        else {
          message = `A draft is one line. ${phase === 'review' ? `Press ${key} to paste it and press Enter.` : 'Preview it again to send it.'}`;
          render();
        }
      });
    }
    // Keys are for the form alone, not for the page or the terminal by it.
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut']) root.addEventListener(type, (e) => e.stopPropagation());
    generate.addEventListener('click', ask_);
    submit.addEventListener('click', () => send_(CLICK_GUARD_MS));
    cancel.addEventListener('click', () => {
      if (phase === 'sending') return;
      if (!inline) {
        discard();
        return onDone?.('');
      }
      const drafting = phase === 'drafting';
      drop();
      if (!drafting) original = null;
      set(hasLine() ? 'stale' : 'write');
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
        message = `An instruction has at most ${MAX_INPUT} characters.`;
        render();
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
        if (on) message = state === 'stopping' ? 'Writing down the last words…' : detail ? `Hearing: ${detail}` : 'Listening. The words are added to the instruction.';
        else if (state === 'idle') message = detail || (/^(?:Listening|Hearing|Writing down)/.test(message) ? '' : message);
        render();
      },
    });
    mic.title = 'Speak the instruction. Nothing is previewed or sent by itself.';
    mic.setAttribute('aria-pressed', 'false');
    mic.addEventListener('click', () => {
      if (dictation.state() === 'listening') dictation.stop();
      else if (dictation.state() === 'asking') dictation.abort();
      else if (phase !== 'sending') dictation.start();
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
      receive, suspend, insert, grow,
      quiet: () => dictation?.abort(),
      sync(next, why) {
        if (next) tab = next; // tmux names a tab after its program
        problem = why;
        if (phase === 'sending') return render(); // the daemon says how it went
        if (problem) suspend(tab.active ? problem : LEFT);
        else render();
      },
      focus() {
        if (root.contains(document.activeElement)) return;
        (phase === 'review' ? preview : request).input.focus({ preventScroll: true });
        grow();
      },
      dispose() {
        if (disposed) return;
        dictation?.abort();
        disposed = true;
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
      onDone(said) {
        close();
        if (said) notice(said);
      },
    });
    const showName = () => (title.textContent = `Give an instruction · ${form.tab.name}`);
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
      if (!form.sending()) close();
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
  return { menuItems, ask, onMessage, sync, refresh, suspend, close, inline, isOpen: () => Boolean(current) };
}
