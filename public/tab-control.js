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
// Where the line in the preview is from.
export function origin({ model, resume }) {
  if (resume === 'session') return 'resumes the session named in this tab';
  if (resume === 'list') return 'lists the sessions to choose from, because this tab names none';
  return model ? `drafted by ${model}` : 'your own words, because the model changed them';
}

export function makeTabControl({ send, focus, notice, statusOf = () => null }) {
  let current;
  let sequence = 0;

  function available(tab, state) {
    return tab?.active && !tab.watch && !tab.deleting && !tab.remote &&
      state.panes.filter((p) => p.window === tab.id).length === 1;
  }
  function menuItems(tab, state) {
    if (!available(tab, state)) return [];
    return [['Ask a model…', 'Preview a command or a message to the coding agent in this tab', () => ask(tab, state)]];
  }
  // Open the dialog, or say why not.
  function ask(tab, state) {
    const problem = controlProblem(tab, state?.panes ?? [], statusOf(tab));
    if (problem) notice(problem);
    else open(tab);
  }
  function sync(state) {
    if (!current) return;
    const tab = state.windows.find((w) => w.id === current.tab.id && w.uid === current.tab.uid);
    if (!available(tab, state)) {
      const sending = current.sending();
      close();
      if (!sending) notice('The tab changed, so nothing was sent. Start again to make a new preview.');
    } else current.rename(tab);
  }
  function close() {
    if (!current) return;
    if (current.sending()) notice('Interrupted while sending. The text may be in the tab, so check it before trying again.');
    current.cancel();
    current.dialog.close();
    current.dialog.remove();
    current = null;
    focus();
  }
  function onMessage(msg) {
    current?.receive(msg);
  }
  function open(tab) {
    close();
    const dialog = document.createElement('dialog');
    dialog.className = 'tab-control';
    dialog.setAttribute('aria-labelledby', 'tab-control-title');
    const title = document.createElement('strong');
    title.id = 'tab-control-title';
    const field = (caption) => {
      const label = document.createElement('label');
      const name = document.createElement('span');
      name.textContent = caption;
      const input = document.createElement('textarea');
      input.rows = 3;
      input.maxLength = 2048;
      input.spellcheck = false;
      input.autocomplete = 'off';
      label.append(name, input);
      return { label, name, input };
    };
    const request = field('What would you like to do?');
    const preview = field('Preview');
    preview.label.hidden = true;
    const what = document.createElement('p');
    what.className = 'what';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const buttons = document.createElement('div');
    buttons.className = 'buttons';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    const generate = document.createElement('button');
    generate.textContent = 'Preview';
    generate.className = 'primary';
    const submit = document.createElement('button');
    submit.textContent = 'Paste + Enter';
    submit.className = 'primary';
    buttons.append(cancel, generate, submit);
    dialog.append(title, request.label, preview.label, what, status, buttons);
    // Keys are for the dialog alone, not for the page or the terminal under it.
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut']) dialog.addEventListener(type, (e) => e.stopPropagation());

    let id;
    let ticket;
    let sending = false;
    let reviewing = false;
    const showName = () => {
      title.textContent = `Give an instruction · ${tab.name}`;
      if (reviewing) what.textContent = `Review this line before sending it to “${tab.name}”.`;
    };
    // tmux names a tab after its program. Only the texts change: the draft,
    // its ticket and the focus are of the same tab.
    const rename = (now) => {
      if (now.name === tab.name) return;
      tab = now;
      showName();
    };
    showName();
    const invalidate = () => {
      if (id) send({ t: 'tab-control', action: 'cancel', id });
      id = ticket = null;
      reviewing = false;
      status.textContent = '';
      what.textContent = 'A local model gets your instruction and the recent text of this terminal, and drafts one line for you to review. Nothing is sent yet.';
      preview.label.hidden = submit.hidden = true;
      generate.hidden = false;
      generate.disabled = !request.input.value.trim();
    };
    const validate = () => {
      const input = preview.input.value;
      const invalid = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(input);
      status.textContent = invalid ? 'Use one line of plain text.' : '';
      submit.disabled = invalid || !input.trim() || !ticket;
    };
    const receive = (msg) => {
      if (id !== msg.id) return;
      if (msg.sent) {
        id = null;
        sending = false;
        close();
        notice(`Pasted into ${tab.name}, and pressed Enter.`);
        return;
      }
      sending = false;
      request.input.disabled = preview.input.disabled = cancel.disabled = false;
      if (msg.error) {
        invalidate();
        status.textContent = msg.error;
        return;
      }
      ticket = msg.ticket;
      preview.name.textContent = `${msg.agent ? 'Message to' : 'Command for'} ${msg.program} · ${origin(msg)}`;
      reviewing = true;
      showName();
      preview.input.value = msg.input;
      preview.label.hidden = submit.hidden = false;
      generate.hidden = true;
      validate();
      preview.input.focus();
    };
    current = { tab, dialog, receive, cancel: invalidate, sending: () => sending, rename };
    invalidate();
    request.input.addEventListener('input', invalidate);
    preview.input.addEventListener('input', validate);
    generate.addEventListener('click', () => {
      invalidate();
      id = ++sequence;
      what.textContent = 'Nothing is sent yet.';
      status.textContent = 'Drafting with the local model…';
      generate.disabled = true;
      send({ t: 'tab-control', action: 'preview', id, w: tab.id, uid: tab.uid, instruction: request.input.value });
    });
    submit.addEventListener('click', () => {
      if (!ticket || sending || submit.disabled) return;
      sending = true;
      submit.disabled = cancel.disabled = true;
      request.input.disabled = preview.input.disabled = true;
      status.textContent = 'Sending…';
      send({ t: 'tab-control', action: 'send', id, ticket, input: preview.input.value });
    });
    cancel.addEventListener('click', close);
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!sending) close();
    });
    document.body.append(dialog);
    dialog.showModal();
    request.input.focus();
  }
  return { menuItems, ask, onMessage, sync, close, isOpen: () => Boolean(current) };
}
