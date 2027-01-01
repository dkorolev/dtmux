// tmux mode (the default): the page is a tmux control-mode client.
//
// Every tmux pane gets its own xterm.js terminal, placed where tmux's layout
// puts it, and each tmux window is a tab. Pane output streams into the
// terminals, so scrollback lives in the browser and the mouse wheel scrolls
// locally with no round trip. Keystrokes go to the pane as raw bytes, encoded
// by xterm.js for whatever the program asked for (Shift+Enter included). The
// tmux prefix key is the exception: prefix sequences go through tmux's own
// key bindings, so splits, new windows and the rest keep working.
import { withoutTicks } from './inline-code.js';
import { createTerminal, leaveQueriesToTmux, base64ToBytes, socketUrl, DEFAULT_TEXT_SIZE, TEXT_SIZE_MIN, TEXT_SIZE_MAX, textSize, saveTextSize } from './terminal-common.js';
import { attachImagePaste, fileToMessage, flashPastedImage } from './paste-image.js';
import { makePanels } from './panels.js';
import { LEFT, makeTabControl } from './tab-control.js';
import { flipsSummary, isStale, linkText, makeTabSummary, recordingText, stateWord, tabBadge, tabLabel } from './tab-summary.js';
import { tabSwitchDebug } from './tab-switch-debug.js';
import { makeStepReplay } from './step-replay.js';
import { makeTabViews } from './tab-views.js';
import { makeSplitSizes, makeSplitView, splitGeometry } from './split-view.js';
import { orderTabs, parseLayout, paneBorders, tmuxKeyName, windowSwitchDirection } from './tmux-util.js';

export function startTmuxMode({ container, toolbar, params }) {
  const tabDebug = tabSwitchDebug(params.get('debugTabs') === '1');
  const stage = document.createElement('div');
  stage.className = 'tmux-stage';
  container.append(stage);

  const panes = new Map(); // pane id -> { term, el }
  const windowEls = new Map(); // window id -> element
  // The cell size follows the text size and the device pixel ratio (xterm.js
  // rounds rows to whole device pixels), so it is measured again when either
  // changes: see relayout.
  let cell = measureCell(stage);
  let grid = gridSize();
  let lastState = null; // the last 'state', to lay the panes out again
  let ws = null;
  let ended = false; // the server said goodbye; the socket closing is expected
  let taken = false; // a newer page has the session (see showTaken)
  const TAKEN_CODE = 4001; // keep in sync with server/app.js
  let sessionName = params.get('session') || 'dtmux';
  let activeWindow = null;
  // Toolbar tabs. Live windows, and windows saved when dtmux last stopped
  // (dotted until tapped, which reopens them). A tapped one is pending until
  // its window shows up, and keeps its place meanwhile. Tabs are keyed by the
  // window's long id, which a saved window keeps when reopened, and ordered by
  // `tabOrder`: the user's drag-and-drop order, persisted by the daemon.
  let liveWindows = [];
  let savedWindows = [];
  let remotes = []; // [{ name, label, color, noun, lifetime, paid, plan }] from ~/.dtmux.yaml
  const pending = new Map(); // long id -> saved window, tapped, not live yet
  let idle = false;
  let haveState = false; // false while (re)connecting: the old tabs stay put, dimmed
  let draggingTab = false;
  const ORDER_KEY = `dtmux.tabOrder.${params.get('session') || ''}`;
  let tabOrder = [];
  let receivedOrder = false;
  let seedOrder = false;
  let syncLiveOrder = false;
  const tabEls = new Map(); // key -> button
  const tabInfo = new Map(); // window id -> { panes, at }: the tooltip's facts, fetched on hover
  const closingTabs = new Set(); // keys of tabs being disconnected (their agent is asked to quit first)
  let activePane = null;
  // Tracked tabs can show a summary in place of their terminal, or beside it.
  // The terminal keeps running, and nothing typed reaches it (see send). Under
  // a summary it keeps its size, too. In a split it has what is left for it.
  const views = makeTabViews(() => sessionStorage, `dtmux.tabViews.${params.get('session') || ''}`, `dtmux.summaries.${params.get('session') || ''}`);
  const tracking = new Map(); // long id -> the daemon's status of a tracked tab
  const summaries = new Map(); // window id -> its summary or split view
  const viewOf = (w) => (w?.tracked ? views.of(w.uid) : 'terminal');
  const splitSizes = makeSplitSizes(() => localStorage, 'dtmux.splitSizes'); // where the line in a split tab is
  const splitOf = (w) => (viewOf(w) === 'split' ? splitGeometry(stage.clientWidth, stage.clientHeight, cell, splitSizes.of(w.uid)) : null);
  const placeSplit = (w, g) => summaries.get(w.id)?.place?.(g, splitSizes.of(w.uid)?.[g.mode]);
  const sentSizes = new Map(); // window id -> the size tmux was last asked for
  const hiddenPane = (id) => {
    const window = lastState?.panes.find((p) => p.id === id)?.window;
    return viewOf(liveWindows.find((w) => w.id === window)) !== 'terminal';
  };
  function focusActive() {
    const view = summaries.get(activeWindow);
    if (view) view.focus();
    else panes.get(activePane)?.term.focus();
  }
  let mcpEnv = {}; // what a program started elsewhere needs to find this dtmux
  let prefix = null; // tmux key name, e.g. "C-a"
  let prefixArmed = false;
  const swallowedKeyUps = new Set();

  // While the daemon is unreachable: { overlayTimer }. Loopback is cheap,
  // so retry often and come back as soon as the daemon does.
  const RETRY_MS = 333;
  let retry = null;

  const panels = makePanels({ send: (msg) => send(msg), focus: () => focusActive() });
  const send = (msg) => {
    if (msg.t === 'in' && (msg.d === '\x03' || msg.d === '\x04') && panes.get(msg.p)?.initializedOn !== ws) return;
    // What a terminal answers to a program by itself is not typed.
    if (['in', 'paste-image'].includes(msg.t) && hiddenPane(msg.p) && !(msg.t === 'in' && /^\x1b\[\?\d+u$/.test(msg.d))) return;
    if (msg.t === 'keys' && hiddenPane(activePane)) return;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const control = makeTabControl({ send, notice: showNotice, focus: () => focusActive(), onTerminal: (tab) => setView(tab.uid, 'terminal'), statusOf: (tab) => tracking.get(tab.uid) });
  const replay = makeStepReplay({ send, focus: () => focusActive() });
  let clientLogSent = 0;
  let clientLogResetAt = Date.now() + 60_000;
  const queuedClientLogs = []; // events captured while offline, flushed on next ws.onopen
  function reportClientLog(kind, { message, stack, details } = {}) {
    const now = Date.now();
    if (now > clientLogResetAt) {
      clientLogSent = 0;
      clientLogResetAt = now + 60_000;
    }
    if (++clientLogSent > 60) return;
    const payload = {
      t: 'client-log',
      kind,
      ...(message ? { message: String(message) } : {}),
      ...(stack ? { stack: String(stack) } : {}),
      details: { at: new Date(now).toISOString(), ...(details ?? {}) },
    };
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    } else {
      if (queuedClientLogs.length >= 20) queuedClientLogs.shift();
      queuedClientLogs.push(payload);
    }
  }
  function flushClientLogs() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !queuedClientLogs.length) return;
    for (const payload of queuedClientLogs.splice(0)) ws.send(JSON.stringify(payload));
  }
  window.addEventListener('error', (ev) => {
    reportClientLog('window-error', {
      message: ev.message || String(ev.error || 'unknown error'),
      stack: ev.error?.stack,
      details: { filename: ev.filename, lineno: ev.lineno, colno: ev.colno },
    });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev.reason;
    reportClientLog('unhandled-rejection', {
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });
  document.addEventListener('visibilitychange', () => {
    reportClientLog('page-visibility', {
      details: {
        visibility: document.visibilityState,
        liveCount: liveWindows.length,
        savedCount: savedWindows.length,
        wsState: ws?.readyState ?? null,
      },
    });
  });
  const openExternal = (url) => send({ t: 'open', url });

  async function sendPastedImage(paneId, file) {
    const host = panes.get(paneId)?.el.parentElement;
    if (host) flashPastedImage(host, file);
    let msg;
    try {
      msg = await fileToMessage(file);
    } catch (err) {
      showNotice(err.message || 'Could not read that image.', 'bad', paneId);
      return;
    }
    if (!msg) {
      showNotice('That image is too large to paste.', 'bad', paneId);
      return;
    }
    send({ ...msg, p: paneId });
  }

  function connect() {
    ended = false;
    const query = { cols: grid.cols, rows: grid.rows };
    if (params.get('session')) query.session = params.get('session');
    ws = new WebSocket(socketUrl(query));
    sentSizes.clear(); // tmux keeps them for one connection
    ws.onopen = () => {
      if (retry) {
        clearTimeout(retry.overlayTimer);
        stage.querySelector('.tmux-overlay')?.remove();
        reportClientLog('page-reconnected', {
          details: { offlineMs: Date.now() - retry.startedAt, attempts: retry.attempts, reason: retry.reason || '' },
        });
      }
      retry = null;
      views.reconnected();
      canRestart = true; // "+" waits for hello: an idle page has no session yet
      toolbar.setStatus('connected', 'ok');
      flushClientLogs();
    };
    ws.onclose = (ev) => {
      replay.close();
      tabDebug.disconnected();
      if (ev.code === TAKEN_CODE) showTaken();
      else if (!ended) retryConnect(ev.reason, ev.code);
    };
    ws.onerror = () => {
      if (!retry) toolbar.setStatus('error', 'bad');
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (err) {
        console.error('[dtmux] bad server message', err);
        reportClientLog('onmessage-bad-json', { message: err?.message });
        return;
      }
      try {
        handleServerMessage(msg, ev.currentTarget);
      } catch (err) {
        console.error('[dtmux] error handling message', msg?.t, err);
        reportClientLog('onmessage-error', { message: err?.message || String(err), stack: err?.stack, details: { msgType: msg?.t } });
      }
    };
  }

  function handleServerMessage(msg, socket) {
      switch (msg.t) {
        case 'idle':
          if (reloadIfStale(msg.build)) return;
          setRemotes(msg.remotes);
          showIdle(msg.session);
          reportClientLog('page-idle', { details: { build: msg.build, savedCount: savedWindows.length, grid } });
          break;
        case 'hello':
          if (reloadIfStale(msg.build)) return;
          stage.querySelector('.tmux-overlay.idle')?.remove();
          idle = false;
          newWindowButton.disabled = false;
          setRemotes(msg.remotes);
          mcpEnv = msg.mcpEnv ?? {};
          prefix = msg.prefix && msg.prefix !== 'None' ? msg.prefix : null;
          sessionName = msg.session;
          toolbar.setStatus(params.get('session') ? `dtmux · ${msg.session}` : 'dtmux', 'brand');
          const commit = msg.commit ?? statusEl.dataset.commit;
          statusEl.dataset.commit = commit;
          toolbar.setTitle(
            `tmux session "${msg.session}" · prefix ${prefix ?? 'none'} · ${grid.cols}×${grid.rows}${commit ? ` · ${commit}` : ''}\nRight-click: selection mode, restart`,
          );
          reportClientLog('page-hello', { details: { build: msg.build, commit, grid, visibility: document.visibilityState } });
          break;
        case 'state': {
          const receivedAt = performance.now();
          applyState(msg);
          control.sync(msg);
          tabDebug.applied(msg.tabSwitch, activeWindow, receivedAt);
          break;
        }
        case 'tracking': {
          const w = liveWindows.find((x) => x.id === msg.w);
          if (!w) break;
          tracking.set(w.uid, msg.status);
          summaries.get(w.id)?.update(w.name, msg.status);
          control.refresh(w, lastState);
          renderTabs();
          break;
        }
        case 'tab-view':
          views.done(msg);
          break;
        case 'tab-switch':
          tabDebug.progress(msg);
          break;
        case 'init': {
          // A terminal kept across a reconnect starts over from the snapshot.
          const pane = panes.get(msg.p);
          if (!pane) break;
          pane.term.reset();
          pane.term.write(base64ToBytes(msg.d), () => { pane.initializedOn = socket; });
          break;
        }
        case 'out':
          panes.get(msg.p)?.term.write(base64ToBytes(msg.d));
          break;
        case 'paste-path':
          if (msg.error) showNotice(msg.error, 'bad', msg.p);
          else if (msg.path) panes.get(msg.p)?.term.paste(msg.path);
          break;
        case 'prompt':
          showPrompt(msg);
          break;
        case 'tab-control-model':
        case 'step-replay':
          void replay.onMessage(msg);
          break;
        case 'tab-control':
          control.onMessage(msg);
          break;
        case 'watch-rejected':
          newWatch(msg.target, msg.text);
          break;
        case 'notice':
          showNotice(msg.text, msg.kind, msg.p);
          break;
        case 'alert':
          onAlert(msg);
          break;
        case 'journal':
          showJournal(msg);
          break;
        case 'info':
          tabInfo.set(msg.w, { panes: msg.panes, upSince: msg.upSince ?? null, at: Date.now() });
          renderTabs();
          break;
        case 'delete-code':
          deleteCodeAsk?.(msg);
          deleteCodeAsk = null;
          break;
        case 'saved':
          savedWindows = Array.isArray(msg.windows) ? msg.windows : [];
          if ('order' in msg) {
            receivedOrder = true;
            syncLiveOrder = true;
            seedOrder = msg.order === null;
            tabOrder = msg.order ?? loadLegacyOrder();
          }
          renderTabs();
          break;
        case 'taken':
          showTaken();
          break;
        case 'remotes':
          setRemotes(msg.remotes);
          break;
        case 'exit':
          ended = true;
          if (msg.sessionGone) showEnded('session ended', `Session "${sessionName}" ended.`, 'Start a new session');
          else showEnded('detached', `Detached from session "${sessionName}" (${msg.reason}).`, 'Reattach');
          break;
        default:
          panels.onMessage(msg);
      }
  }

  // The files on disk changed since this page loaded them (a soft restart to
  // new code, or just an edit): load them. Nothing is lost, since everything
  // lives in tmux and the daemon saves the tab order. At most once in 10 s, so
  // files still being written cannot make it loop.
  function reloadIfStale(build) {
    const mine = document.getElementById('status').dataset.build;
    if (!build || !mine || mine.startsWith('__') || build === mine) return false;
    try {
      const last = Number(sessionStorage.getItem('dtmux.reloadedAt')) || 0;
      if (Date.now() - last < 10000) return false;
      sessionStorage.setItem('dtmux.reloadedAt', String(Date.now()));
    } catch {}
    ended = true; // the socket closing now is ours
    reportClientLog('page-reload-stale', { details: { mine, build } });
    ws.close();
    location.reload();
    return true;
  }

  // The daemon went away (restarting, stopped, crashed): drop the dead panes,
  // keep the tabs where they are, dimmed, and keep retrying on our own. Only
  // if that takes a while, say how to start the daemon again; a restart is
  // usually back before then.
  const OVERLAY_DELAY_MS = 1500;
  const RESTART_OVERLAY_DELAY_MS = 15000;
  function retryConnect(reason, code) {
    if (!retry) {
      reportClientLog('page-reconnecting', {
        details: { code: code ?? null, reason: reason || '', prevLiveCount: liveWindows.length, prevSavedCount: savedWindows.length },
      });
      // The panes stay on screen, dimmed: after a soft restart the same tmux
      // panes come back and these terminals pick up where they were.
      resetView({ keepPanes: true });
      newWindowButton.disabled = true;
      canRestart = false;
      const restarting = reason === 'dtmux restarting';
      const stopped = reason === 'dtmux stopping';
      toolbar.setStatus(restarting ? 'restarting…' : stopped ? 'stopped' : 'reconnecting…', restarting ? '' : 'bad');
      retry = { startedAt: Date.now(), attempts: 0, reason: reason || '' };
      // A restart asked for shows only "restarting…" up top (closing coding
      // agents first can take seconds); the explanation comes if it lasts.
      retry.overlayTimer = setTimeout(() => showRetryOverlay(stopped || restarting), restarting ? RESTART_OVERLAY_DELAY_MS : OVERLAY_DELAY_MS);
    }
    retry.attempts++;
    setTimeout(connect, RETRY_MS);
  }
  function showRetryOverlay(stopped) {
    if (!retry) return;
    dropPanes();
    {
      const box = document.createElement('div');
      box.className = 'tmux-overlay';
      const lost = document.createElement('p');
      lost.textContent = stopped
        ? 'dtmux is not running. Its windows are saved and come back as dotted tabs once it runs again. Reconnecting by itself, three times a second.'
        : 'Lost the connection to the dtmux daemon. Reconnecting by itself, three times a second.';
      const hint = document.createElement('p');
      hint.textContent = 'If the daemon is stopped, start it again:';
      const cmd = document.createElement('div');
      cmd.className = 'command';
      const code = document.createElement('code');
      code.textContent = document.getElementById('status').dataset.startCmd || 'dtmux';
      const copy = document.createElement('button');
      copy.textContent = 'Copy';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.textContent);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Copy failed';
        }
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      });
      cmd.append(code, copy);
      box.append(lost, hint, cmd);
      stage.append(box);
    }
  }

  // The session does not exist, but windows were saved when dtmux stopped:
  // start nothing. The saved windows are dotted tabs above; clicking one
  // starts the session with it. Or start the session empty from here.
  function showIdle(session) {
    control.suspend('The tab was closed.');
    sessionName = session;
    // The session can end under a connected page (its last window was
    // disconnected): drop its panes, keep the tabs.
    dropPanes();
    liveWindows = [];
    activeWindow = null;
    activePane = null;
    idle = true;
    newWindowButton.disabled = false;
    toolbar.setStatus(params.get('session') ? `dtmux · ${session}` : 'dtmux', 'brand');
    haveState = true;
    renderTabs();
    stage.querySelector('.tmux-overlay.idle')?.remove();
    const box = document.createElement('div');
    box.className = 'tmux-overlay idle';
    const p = document.createElement('p');
    p.textContent = 'Tap a dotted tab to reopen it in its directory.';
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.textContent = 'Start an empty session';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      send({ t: 'new-session' });
    });
    box.append(p, btn);
    stage.append(box);
    btn.focus();
  }

  // A newer page (another browser, or another tab of this one) took the
  // session. This page lets go of everything, tabs included, so the two can
  // never disagree about them, and offers to take the session back.
  function showTaken() {
    if (taken) return;
    taken = true;
    ended = true;
    clearTimeout(retry?.timer);
    clearTimeout(retry?.overlayTimer);
    retry = null;
    resetView();
    for (const el of tabEls.values()) el.remove();
    tabEls.clear();
    tabItems = new Map();
    savedWindows = [];
    pending.clear();
    newWindowButton.disabled = true;
    canRestart = false;
    toolbar.setStatus('open elsewhere', 'bad');
    const box = document.createElement('div');
    box.className = 'tmux-overlay taken';
    const p = document.createElement('p');
    p.textContent = `Session "${sessionName ?? params.get('session') ?? 'dtmux'}" is open in another page or browser.`;
    const btn = document.createElement('button');
    btn.textContent = 'Switch to this page';
    btn.addEventListener('click', () => {
      box.remove();
      taken = false;
      toolbar.setStatus('connecting…');
      connect();
    });
    box.append(p, btn);
    stage.append(box);
    btn.focus();
  }

  // The session is gone or we lost it: drop the dead panes and offer a way back.
  function showEnded(status, text, label) {
    resetView();
    newWindowButton.disabled = true;
    canRestart = false;
    toolbar.setStatus(status, 'bad');
    const box = document.createElement('div');
    box.className = 'tmux-overlay';
    const p = document.createElement('p');
    p.textContent = text;
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.addEventListener('click', () => {
      box.remove();
      toolbar.setStatus('connecting…');
      connect();
    });
    box.append(p, btn);
    stage.append(box);
    btn.focus(); // Enter or Space starts it
  }

  function dropPanes() {
    stage.classList.remove('stale');
    for (const view of summaries.values()) view.remove();
    summaries.clear();
    for (const pane of panes.values()) pane.term.dispose();
    panes.clear();
    for (const el of windowEls.values()) el.remove();
    windowEls.clear();
  }

  function resetView({ keepPanes = false } = {}) {
    control.suspend('The connection was interrupted. Preview again before you send this.', { lost: true });
    if (keepPanes) stage.classList.add('stale');
    else dropPanes();
    closeTabMenu();
    hideTip();
    stage.querySelector('.tmux-overlay')?.remove();
    closePrompt?.(null);
    for (const el of stage.querySelectorAll('.tmux-notice, .tmux-journal')) el.remove();
    // The tabs stay, dimmed, until the next state replaces them in place.
    haveState = false;
    receivedOrder = false;
    toolbar.tabs.classList.add('offline');
    liveWindows = [];
    savedWindows = [];
    pending.clear();
    activeWindow = null;
    activePane = null;
    swallowedKeyUps.clear();
    setPrefixArmed(false);
  }

  // tmux's command prompt and confirmations, drawn here in place of tmux's
  // status line, which control mode does not have. The answer goes back to
  // the server, which runs the binding's command.
  let closePrompt = null;
  function showPrompt({ id, kind, prompts, inputs = [], single, numeric, confirmKey, enterConfirms }) {
    closePrompt?.(null);
    const bar = document.createElement('form');
    bar.className = 'tmux-prompt';
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.spellcheck = false;
    input.autocomplete = 'off';
    if (numeric) input.inputMode = 'numeric';
    bar.append(label, input);
    stage.append(bar);
    const values = [];
    const step = () => {
      label.textContent = prompts[values.length] + ' ';
      input.value = kind === 'confirm' ? '' : (inputs[values.length] ?? '');
    };
    let done = false;
    const finish = (answer) => {
      if (done) return;
      done = true;
      closePrompt = null;
      bar.remove();
      send({ t: 'answer', id, values: answer });
      focusActive();
    };
    closePrompt = finish;
    const next = () => {
      values.push(input.value);
      if (values.length === prompts.length) finish(values);
      else step();
    };
    if (kind === 'confirm') {
      input.readOnly = true;
      input.addEventListener('keydown', (e) => {
        if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
        e.preventDefault();
        finish(e.key === confirmKey || (enterConfirms && e.key === 'Enter') ? [] : null);
      });
    } else {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(null);
        }
      });
      input.addEventListener('input', () => {
        if (numeric) input.value = input.value.replace(/\D/g, '');
        if (single && input.value) next();
      });
    }
    bar.addEventListener('submit', (e) => {
      e.preventDefault();
      if (kind !== 'confirm') next();
    });
    input.addEventListener('blur', () => setTimeout(() => finish(null)));
    step();
    input.focus();
    input.select();
  }

  // Notices (a reopened window's branch, say) show at the top, out of the way
  // of the prompt typed into at the bottom; resume bubbles at the bottom.
  // Both go in 3 s, or on a click.
  const POPUP_MS = 3000;

  const JOURNAL = {
    claude: 'Claude resume session journaled',
    codex: 'Codex resume session journaled',
    cursor: 'Cursor agent resume session journaled',
  };
  function showJournal({ p, agent, command, dir, branch, commit, dirty }) {
    for (const old of stage.querySelectorAll('.tmux-journal')) old.remove();
    const el = document.createElement('div');
    el.className = 'tmux-journal';
    const title = document.createElement('strong');
    title.textContent = JOURNAL[agent] ?? 'Resume session journaled';
    el.append(title);
    if (dir) {
      const where = document.createElement('div');
      where.textContent = dir;
      el.append(where);
    }
    if (branch || commit) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = [branch, commit, dirty ? 'dirty' : 'clean'].filter(Boolean).join(' · ');
      el.append(meta);
    }
    if (command) {
      const cmd = document.createElement('code');
      cmd.textContent = command;
      el.append(cmd);
      el.title = 'Click to copy the resume command';
    }
    el.addEventListener('click', () => {
      if (command) navigator.clipboard?.writeText(command).catch(() => {});
      el.remove();
    });
    placePopup(el, p);
    setTimeout(() => el.remove(), POPUP_MS);
  }

  // A popup about a tab (pane `p`) lives in that tab's window: hidden with
  // it, and gone once you switch away (see applyState). A brand-new pane may
  // not be on the page yet; it gets a moment to arrive. Others: on the stage.
  function placePopup(el, p, tries = 0) {
    const win = p && panes.get(p)?.el.parentElement;
    if (win) return win.append(el);
    if (p && tries < 10) return setTimeout(() => placePopup(el, p, tries + 1), 100);
    stage.append(el);
  }

  function showNotice(text, kind = '', p = null) {
    if (!text) return;
    for (const old of stage.querySelectorAll('.tmux-notice')) old.remove();
    const el = document.createElement('div');
    el.className = `tmux-notice ${kind}`;
    el.textContent = text;
    el.title = 'Click to dismiss';
    el.addEventListener('click', () => el.remove());
    placePopup(el, p);
    setTimeout(() => el.remove(), POPUP_MS);
  }

  let heldViews = null; // a view that waits for what is being sent
  function applyState(state) {
    if (liveWindows.length > 0 && (!Array.isArray(state.windows) || state.windows.length === 0)) {
      reportClientLog('tabs-dropped', {
        details: { prevLiveCount: liveWindows.length, nextLiveCount: state.windows?.length ?? 0, paneCount: state.panes?.length ?? 0 },
      });
    }
    lastState = state;
    const { windows, panes: list } = state;
    const { changed, tell, held } = views.take(windows, control.sending);
    tell.forEach(send);
    clearTimeout(heldViews);
    if (held) heldViews = setTimeout(() => haveState && applyState(lastState), 300);
    // The keyboard stays with the tab in front if it was there. It does not go to a
    // terminal, where it could be in the middle of a sentence for something else.
    const front = windows.find((w) => w.active);
    const flipped = front?.id === activeWindow && changed.has(front.uid);
    let mine = flipped && windowEls.get(front.id)?.contains(document.activeElement);
    for (const uid of changed) if (views.of(uid) === 'split' && control.leave(uid)) mine = flipped;
    const liveIds = new Set(windows.map((w) => w.id));
    for (const [id, el] of windowEls) {
      if (!liveIds.has(id)) {
        summaries.get(id)?.remove();
        summaries.delete(id);
        el.remove();
        windowEls.delete(id);
      }
    }
    for (const w of windows) {
      if (!windowEls.has(w.id)) {
        const el = document.createElement('div');
        el.className = 'tmux-window';
        stage.append(el);
        windowEls.set(w.id, el);
      }
      const el = windowEls.get(w.id);
      el.classList.toggle('active', w.active);
      el.classList.toggle('split', list.filter((p) => p.window === w.id).length > 1);
    }

    const livePanes = new Set(list.map((p) => p.id));
    for (const [id, p] of panes) {
      if (!livePanes.has(id)) {
        p.term.dispose();
        p.el.remove();
        panes.delete(id);
      }
    }
    for (const info of list) {
      const winEl = windowEls.get(info.window);
      if (!winEl) continue;
      const pane = panes.get(info.id) ?? createPane(info, winEl);
      if (pane.el.parentElement !== winEl) winEl.append(pane.el);
    }
    layoutPanes();
    for (const w of windows) renderEnded(w, windowEls.get(w.id), list.find((p) => p.window === w.id));

    const win = windows.find((w) => w.active);
    const pane = win && list.find((p) => p.window === win.id && p.active);
    for (const info of list) panes.get(info.id)?.el.classList.toggle('active', info.active);
    liveWindows = windows;
    haveState = true;
    renderSummaries();
    sizeWindows();
    if (flipped) {
      setPrefixArmed(false);
      if (mine && viewOf(front) !== 'terminal') focusActive();
    }
    stage.classList.remove('stale');
    renderTabs();
    // Popups of the tab left behind go with it.
    if (win && win.id !== activeWindow)
      for (const [id, el] of windowEls) if (id !== win.id) for (const pop of el.querySelectorAll('.tmux-notice, .tmux-journal')) pop.remove();
    if (pane && (pane.id !== activePane || win.id !== activeWindow)) {
      activeWindow = win.id;
      if (askedSwitch?.window === win.id) askedSwitch.landed = true;
      activePane = pane.id;
      replay.settle(activeWindow);
      focusActive();
    }
    alertSeen();
  }

  // Each pane where tmux's layout has it, right of or below the summary if
  // the tab is split.
  function layoutPanes() {
    if (!lastState) return;
    const { windows, panes: list } = lastState;
    for (const w of windows) {
      const winEl = windowEls.get(w.id);
      if (!winEl) continue;
      const layout = new Map(parseLayout(w.layout).map((leaf) => [leaf.id, leaf]));
      const g = splitOf(w);
      const [dx, dy] = [g?.term?.x ?? 0, g?.term?.y ?? 0];
      for (const info of list) {
        const pane = info.window === w.id && panes.get(info.id);
        if (!pane) continue;
        const leaf = layout.get(info.id) ?? { x: 0, y: 0 };
        Object.assign(pane.el.style, {
          left: `${dx + leaf.x * cell.w}px`,
          top: `${dy + leaf.y * cell.h}px`,
          width: `${info.width * cell.w}px`,
          height: `${info.height * cell.h}px`,
        });
        if (pane.term.cols !== info.width || pane.term.rows !== info.height) pane.term.resize(info.width, info.height);
        // Only looked at: the keyboard has nothing to do there.
        if (pane.term.textarea) pane.term.textarea.tabIndex = g ? -1 : 0;
      }
      renderBorders(winEl, bordersFor(w, list), dx, dy);
      if (g) placeSplit(w, g);
    }
  }

  // Tell tmux how large the split tabs are. The others have the page's size.
  function sizeWindows() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const w of liveWindows) {
      const term = splitOf(w)?.term;
      const want = term ? `${term.cols}x${term.rows}` : '';
      if ((sentSizes.get(w.id) ?? '') === want) continue;
      sentSizes.set(w.id, want);
      send({ t: 'window-size', w: w.id, ...(term ? { cols: term.cols, rows: term.rows } : {}) });
    }
    const live = new Set(liveWindows.map((w) => w.id));
    for (const id of sentSizes.keys()) if (!live.has(id)) sentSizes.delete(id);
  }

  // Put a summary over the tabs that show one, or beside their terminal, and
  // take it off the others.
  function renderSummaries() {
    const live = new Set(liveWindows.map((w) => w.uid));
    for (const uid of tracking.keys()) if (!live.has(uid)) tracking.delete(uid);
    for (const w of liveWindows) {
      const winEl = windowEls.get(w.id);
      if (!winEl) continue;
      const kind = viewOf(w);
      let view = summaries.get(w.id);
      if (view && (view.kind !== kind || view.uid !== w.uid)) {
        view.remove();
        summaries.delete(w.id);
        view = null;
      }
      if (!view && kind !== 'terminal') {
        view = makeOverview(w, kind, winEl);
        summaries.set(w.id, view);
      }
      view?.update(w.name, tracking.get(w.uid));
      const g = splitOf(w);
      if (g) placeSplit(w, g);
      winEl.classList.toggle('summarized', kind === 'summary' || g?.mode === 'panel');
      winEl.classList.toggle('split-view', kind === 'split');
    }
    replay.settle(activeWindow);
  }
  // The line in a split tab is dragged: the page follows at once, and tmux, which
  // draws the terminal anew for each size, a few times a second and at the end.
  let splitFrame = 0;
  let splitTimer = null;
  function resizeSplit(uid, mode, part, keep) {
    splitSizes.set(uid, mode, part, keep);
    if (keep) {
      cancelAnimationFrame(splitFrame);
      clearTimeout(splitTimer);
      splitFrame = 0;
      splitTimer = null;
      layoutPanes();
      return sizeWindows();
    }
    splitFrame ||= requestAnimationFrame(() => {
      splitFrame = 0;
      layoutPanes();
    });
    splitTimer ??= setTimeout(() => {
      splitTimer = null;
      sizeWindows();
    }, 100);
  }
  function makeOverview(w, kind, winEl) {
    const summary = makeTabSummary({
      onTerminal: () => setView(w.uid, 'terminal'),
      ...(kind === 'split'
        ? { onSummary: () => setView(w.uid, 'summary') }
        : { onSplit: () => setView(w.uid, 'split'), onAsk: () => control.ask(liveWindows.find((x) => x.uid === w.uid), lastState) }),
      onMenu: (x, y) => showTabMenu(w.uid, x, y),
      replay: { attach: (anchor, chip, step) => replay.attach(anchor, chip, () => {
        const s = liveWindows.some((x) => x.id === w.id && x.id === activeWindow) && step();
        return s ? { ...s, w: w.id } : null;
      }) },
    });
    const common = { kind, uid: w.uid, update: summary.update, tick: summary.tick };
    if (kind === 'summary') {
      winEl.append(summary.el);
      return { ...common, focus: summary.focus, remove: () => summary.el.remove() };
    }
    const composer = control.inline(w, lastState);
    const split = makeSplitView({ summary, composer, onSize: (mode, part, keep) => resizeSplit(w.uid, mode, part, keep) });
    winEl.append(split.panel, split.divider, split.bar);
    return { ...common, focus: composer.focus, place: split.place, remove: split.remove, composer };
  }
  // The ages in it ("12s ago") move on by themselves, and so does the wait
  // for the model and the clock, by the second.
  let summaryTicks = 0;
  setTimeout(function tick() {
    setTimeout(tick, 1003 - (Date.now() % 1000)); // just after the clock's second begins
    summaryTicks++;
    const w = liveWindows.find((x) => x.id === activeWindow);
    const status = w && tracking.get(w.uid);
    const view = w && summaries.get(w.id);
    if (!view || document.visibilityState !== 'visible') return;
    if (summaryTicks % 5 && !status?.retryAt && !status?.link?.retryAt) view.tick();
    else view.update(w.name, status);
  }, 0);

  // What a tracked tab shows: 'terminal', 'summary' or 'split'. The tab comes to
  // the front. `focus`: false leaves it where it is, on the tab for one using
  // the keyboard.
  function setView(uid, view, { focus = true } = {}) {
    const w = liveWindows.find((x) => x.uid === uid);
    if (!w?.tracked) return;
    send(views.ask(w, view));
    if (!w.active) requestTabSwitch(w.id, 'summary');
    setPrefixArmed(false);
    renderSummaries();
    layoutPanes();
    sizeWindows();
    renderTabs();
    if (w.active && focus) focusActive();
  }

  // In a split tab the keyboard is for the instruction, wherever the pointer
  // was last. The terminal can be scrolled, and its text selected and copied.
  const splitView = () => {
    const view = summaries.get(activeWindow);
    return view?.composer && !replay.holds() && !control.isOpen() && !tabMenu && !document.querySelector('dialog[open], .confirm-delete, .tmux-prompt, .tab-rename') ? view : null;
  };
  const inPane = (target) => target instanceof Element && target.closest('.split-view > .tmux-pane');
  const isField = (target) => target instanceof Element && target.closest('input, textarea, select, [contenteditable]');
  let lastPointer = 'mouse';
  window.addEventListener('pointerdown', (e) => (lastPointer = e.pointerType), true);
  stage.addEventListener('focusin', (e) => {
    if (!inPane(e.target)) return;
    if (lastPointer === 'touch') e.target.blur(); // or the keyboard of a phone comes up
    else summaries.get(activeWindow)?.focus();
  });
  window.addEventListener('keydown', (e) => {
    const view = splitView();
    if (!view || e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1 || isField(e.target)) return;
    if (e.target !== document.body && (!e.target.classList?.contains('tab-summary') || e.key === ' ')) return;
    view.composer.focus(); // and the letter goes there
  }, true);
  window.addEventListener('paste', (e) => {
    const view = splitView();
    if (!view || (isField(e.target) && !inPane(e.target))) return;
    const text = e.clipboardData?.getData('text/plain');
    e.preventDefault();
    e.stopPropagation();
    if (!text) return showNotice('Only text can be pasted into an instruction. Show the terminal to paste an image into it.');
    view.composer.focus();
    view.composer.insert(text);
  }, true);
  window.addEventListener('copy', (e) => {
    const view = splitView();
    const field = isField(e.target);
    if (!view || (field && field.selectionStart !== field.selectionEnd) || (!field && String(getSelection()))) return;
    const term = lastState.panes.filter((p) => p.window === activeWindow).map((p) => panes.get(p.id)?.term).find((x) => x?.hasSelection());
    if (!term) return;
    e.clipboardData.setData('text/plain', term.getSelection());
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // A tab glows when its long command ends (green, red when it failed), when
  // its program sends a notification, or when it rings in the background (see
  // noteAlerts in server/tmux-session.js). The glow is a tmux window option,
  // so it outlasts reloads and restarts; it goes once the tab has been in
  // front of you for a moment.
  const ALERT_SEEN_MS = 1500;
  const ALERT_WORDS = { done: 'Finished', failed: 'Failed', notify: 'Notification', bell: 'Bell' };
  let seen = null; // { w, timer }
  const looking = () => document.visibilityState === 'visible' && document.hasFocus();
  function alertSeen() {
    const w = liveWindows.find((x) => x.active && x.alert);
    if (!w || !looking()) {
      clearTimeout(seen?.timer);
      seen = null;
      return;
    }
    if (seen?.w === w.id) return;
    clearTimeout(seen?.timer);
    seen = {
      w: w.id,
      timer: setTimeout(() => {
        seen = null;
        if (looking() && liveWindows.some((x) => x.id === w.id && x.active && x.alert)) send({ t: 'alert-seen', w: w.id });
      }, ALERT_SEEN_MS),
    };
  }
  window.addEventListener('focus', alertSeen);
  window.addEventListener('blur', alertSeen);
  document.addEventListener('visibilitychange', alertSeen);

  // Said as it happens: a popup while you are on the page, a desktop
  // notification while you are away (when the browser allows them, see the
  // dtmux menu). Not for the tab you are looking at: you saw it.
  const NOTIFY_KEY = 'dtmux.desktopNotifications';
  const canNotify = () => 'Notification' in window;
  const notifyOn = () => canNotify() && Notification.permission === 'granted' && localStorage.getItem(NOTIFY_KEY) !== 'off';
  let toldAboutNotify = false;
  function onAlert({ p, kind, text }) {
    const winId = lastState?.panes.find((x) => x.id === p)?.window;
    const w = liveWindows.find((x) => x.id === winId);
    if (!w || (w.active && looking())) return;
    if (looking()) {
      showNotice(`${w.name}: ${text}`, kind === 'failed' ? 'bad' : '');
      return;
    }
    if (notifyOn()) {
      const n = new Notification(`${kind === 'done' ? '✓ ' : kind === 'failed' ? '✗ ' : ''}${w.name}`, {
        body: text,
        tag: `dtmux-${w.uid || w.id}`,
        icon: '/favicon.svg',
      });
      n.onclick = () => {
        window.focus();
        n.close();
        if (liveWindows.some((x) => x.id === w.id)) requestTabSwitch(w.id, 'notification');
      };
    } else if (!toldAboutNotify && canNotify() && Notification.permission === 'default') {
      toldAboutNotify = true; // seen on coming back
      showNotice('Tabs glow when a long command ends or a program wants you. To hear of it while away, turn on Desktop notifications in the dtmux menu (top right).');
    }
  }
  function notifyItem() {
    const on = notifyOn();
    const toggle = () => {
      if (on) return localStorage.setItem(NOTIFY_KEY, 'off');
      localStorage.removeItem(NOTIFY_KEY);
      if (Notification.permission === 'denied')
        showNotice('This browser blocks notifications from this page: allow them in its site settings, then try again.', 'bad');
      else if (Notification.permission === 'default')
        Notification.requestPermission().then((r) => r !== 'granted' && showNotice('Desktop notifications stay off: the browser did not allow them.', 'bad'));
    };
    return [
      'Desktop notifications',
      'While you are away from this page: when a long command ends, or a program in a tab sends a notification',
      toggle,
      '',
      on,
    ];
  }

  // A remote tab not connected to its machine's tmux (detached there, or
  // the connection down and Ctrl+C pressed): the machine still runs, so the
  // tab stays with a choice, as buttons (the terminal offers the same
  // as keys, which is what the buttons press).
  function renderEnded(w, winEl, pane) {
    let box = winEl.querySelector(':scope > .remote-ended');
    if (!w.remote?.ended || w.deleting || !pane) return box?.remove();
    const r = remoteOf(w);
    if (box?.dataset.host === w.remote.host) return;
    box?.remove();
    box = document.createElement('div');
    box.className = 'remote-ended';
    box.dataset.host = w.remote.host;
    box.style.setProperty('--remote', r.color);
    const title = document.createElement('strong');
    title.textContent = `Not connected to ${r.label} ${r.noun} ${w.remote.host}`;
    const info = document.createElement('div');
    info.textContent = `The ${r.noun} is still there (${r.lifetime}).`;
    const row = document.createElement('div');
    row.className = 'buttons';
    const button = (label, cls, run) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.className = cls;
      b.addEventListener('click', run);
      row.append(b);
    };
    button('Reconnect', 'primary', () => send({ t: 'in', p: pane.id, d: '\r' }));
    button(`Delete the ${r.noun}…`, 'danger', () => {
      askDeleteCode({ w: w.id }, (code) => confirmDelete(r, w.remote.host, code, () => send({ t: 'close', w: w.id, code })));
    });
    box.append(title, info, row);
    winEl.append(box);
  }

  function createPane(info, winEl) {
    const el = document.createElement('div');
    el.className = 'tmux-pane';
    winEl.append(el);
    const term = createTerminal({ cols: info.width, rows: info.height, openExternal, keyHandler });
    leaveQueriesToTmux(term);
    term.open(el);
    attachImagePaste(el, (file) => sendPastedImage(info.id, file));
    // Only looked at, it scrolls also under a program that wants the wheel.
    let wheel = 0;
    term.attachCustomWheelEventHandler((e) => {
      if (term.modes.mouseTrackingMode === 'none' || !hiddenPane(info.id)) return true;
      e.preventDefault();
      wheel += e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * term.rows : e.deltaY / cell.h;
      const lines = Math.trunc(wheel);
      wheel -= lines;
      if (lines) term.scrollLines(lines);
      return false;
    });
    term.onData((d) => send({ t: 'in', p: info.id, d }));
    term.onBinary((d) => send({ t: 'in', p: info.id, d, bin: true }));
    // Clicking a pane makes it tmux's active pane too.
    el.addEventListener(
      'mousedown',
      () => {
        if (activePane !== info.id) {
          activePane = info.id;
          send({ t: 'select-pane', p: info.id });
        }
      },
      true,
    );
    const pane = { term, el };
    panes.set(info.id, pane);
    return pane;
  }

  // The gutter between panes is ours, not tmux's. A drag there asks tmux to
  // resize; the layout notification moves the terminals, same as a key binding.
  function bordersFor(win, list) {
    const layout = new Map(parseLayout(win.layout).map((leaf) => [leaf.id, leaf]));
    const leaves = list
      .filter((p) => p.window === win.id)
      .map((p) => {
        const leaf = layout.get(p.id) ?? { x: 0, y: 0 };
        return { id: p.id, x: leaf.x, y: leaf.y, w: p.width, h: p.height };
      });
    return paneBorders(leaves);
  }

  function renderBorders(winEl, borders, dx = 0, dy = 0) {
    if (!winEl) return;
    for (const old of winEl.querySelectorAll('.tmux-resize')) old.remove();
    for (const border of borders) {
      const el = document.createElement('div');
      el.className = `tmux-resize ${border.axis}`;
      const across = border.axis === 'x' ? cell.w : cell.h;
      const along = border.axis === 'x' ? cell.h : cell.w;
      const thickness = Math.max(border.gap * across, 6);
      const at = border.at * across - (thickness - border.gap * across) / 2;
      const start = border.lo * along;
      const length = (border.hi - border.lo) * along;
      if (border.axis === 'x') {
        Object.assign(el.style, { left: `${dx + at}px`, width: `${thickness}px`, top: `${dy + start}px`, height: `${length}px` });
      } else {
        Object.assign(el.style, { top: `${dy + at}px`, height: `${thickness}px`, left: `${dx + start}px`, width: `${length}px` });
      }
      el.addEventListener('mousedown', (e) => startResize(e, border, dx, dy));
      winEl.append(el);
    }
  }

  function startResize(e, border, dx, dy) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const across = border.axis === 'x' ? cell.w : cell.h;
    const start = border.axis === 'x' ? e.clientX : e.clientY;
    let dragged = false;
    let last = null;
    const shield = document.createElement('div');
    shield.className = `tmux-resize-shield ${border.axis}`;
    const move = (ev) => {
      if (!dragged && Math.abs((border.axis === 'x' ? ev.clientX : ev.clientY) - start) < 3) return;
      if (!dragged) {
        dragged = true;
        stage.append(shield);
      }
      const rect = stage.getBoundingClientRect();
      const pos = (border.axis === 'x' ? ev.clientX - rect.left - dx : ev.clientY - rect.top - dy);
      const size = Math.floor(pos / across + 1e-6) - border.origin;
      if (size < 1 || size === last) return;
      last = size;
      send({ t: 'resize-pane', p: border.pane, axis: border.axis, size });
    };
    const up = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      shield.remove();
      if (!dragged) {
        activePane = border.pane;
        send({ t: 'select-pane', p: border.pane });
        panes.get(border.pane)?.term.focus();
      }
    };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
  }

  function loadLegacyOrder() {
    try {
      const v = JSON.parse(localStorage.getItem(ORDER_KEY));
      return Array.isArray(v) ? v.filter((k) => typeof k === 'string') : [];
    } catch {
      return [];
    }
  }
  function saveOrder() {
    send({ t: 'tab-order', order: tabOrder });
  }

  // Every tab, in toolbar order: { key, kind: 'live' | 'saved' | 'pending', w }.
  function currentTabs() {
    const live = new Set(liveWindows.map((w) => w.uid));
    for (const uid of pending.keys()) if (live.has(uid)) pending.delete(uid);
    const saved = new Set(savedWindows.map((w) => w.id));
    const items = [
      ...[...liveWindows].sort((a, b) => a.index - b.index).map((w) => ({ key: w.uid || w.id, kind: 'live', w })),
      ...savedWindows.filter((w) => !live.has(w.id)).map((w) => ({ key: w.id, kind: pending.has(w.id) ? 'pending' : 'saved', w })),
      ...[...pending].filter(([uid]) => !saved.has(uid)).map(([uid, w]) => ({ key: uid, kind: 'pending', w })),
    ];
    const { tabs, order } = orderTabs(tabOrder, items);
    if ((seedOrder && tabs.length) || order.length !== tabOrder.length || order.some((id, i) => id !== tabOrder[i])) {
      seedOrder = false;
      tabOrder = order;
      saveOrder();
    }
    return tabs;
  }

  // Tabs are updated in place, never rebuilt, so nothing under the pointer
  // moves or loses its press when a state arrives.
  let tabItems = new Map(); // key -> current tab item
  // A newly active tab scrolled out of sight (switched to from the keyboard)
  // slides into view, with a bit of its neighbour showing. Only when the
  // active tab changes, so scrolling the tab bar by hand is left alone.
  // A tab you clicked is not moved: it is under the pointer, so in view, and
  // sliding it there (one near the edge of a narrow window) made it jump.
  let shownActive = null;
  let clickedTab = null; // { key, at }: the tab clicked last, for 10s
  const clicked = (key) => clickedTab?.key === key && Date.now() - clickedTab.at < 10000;
  let shownKinds = null; // key -> kind at the last render
  function revealTab(el) {
    const bar = toolbar.tabs;
    if (!el || bar.scrollWidth <= bar.clientWidth) return;
    const margin = 24;
    const r = el.getBoundingClientRect();
    const left = r.left - bar.getBoundingClientRect().left + bar.scrollLeft;
    const right = left + r.width;
    let to = null;
    if (left - margin < bar.scrollLeft) to = left - margin;
    else if (right + margin > bar.scrollLeft + bar.clientWidth) to = right + margin - bar.clientWidth;
    if (to !== null) bar.scrollTo({ left: Math.max(0, to), behavior: 'smooth' });
  }

  const PAGE_TITLE = document.title;
  function renderTabs() {
    if (!haveState || !receivedOrder || draggingTab) return;
    toolbar.tabs.classList.remove('offline');
    const tabs = currentTabs();
    const landed = tabs.some((t) => t.kind === 'live' && tabItems.get(t.key)?.kind === 'pending');
    tabItems = new Map(tabs.map((t) => [t.key, t]));
    for (const [key, el] of tabEls) {
      if (!tabItems.has(key)) {
        el.remove();
        tabEls.delete(key);
      }
    }
    let prev = null;
    for (const t of tabs) {
      let el = tabEls.get(t.key);
      if (!el) {
        el = tabButton(t.key);
        tabEls.set(t.key, el);
      }
      const label = t.w.name;
      if (el.textContent !== label && renamingKey !== t.key) el.textContent = label;
      if (t.kind !== 'live') closingTabs.delete(t.key); // closed: done
      el.className =
        (t.kind === 'live'
          ? `${t.w.active ? 'active' : ''}${closingTabs.has(t.key) ? ' closing' : ''}`
          : t.kind === 'pending'
            ? 'saved pending'
            : 'saved') + (t.w.remote || t.w.watch ? ' remote' : '') + (t.w.tracked ? ' tracked' : '');
      const status = t.kind === 'live' && t.w.tracked ? tracking.get(t.w.uid) : null;
      const badge = tabBadge(status);
      if ((el.dataset.badge ?? '') !== (badge?.text ?? '')) {
        // Drawn by the stylesheet, so the button's text stays the tab's name.
        if (badge) Object.assign(el.dataset, { badge: badge.text, badgeKind: badge.kind });
        else {
          delete el.dataset.badge;
          delete el.dataset.badgeKind;
        }
      }
      if (t.w.tracked) el.setAttribute('aria-label', tabLabel(label, t.kind === 'live', status, t.kind === 'live' ? viewOf(t.w) : undefined));
      else el.removeAttribute('aria-label');
      if (t.kind === 'live' && t.w.tracked) {
        el.classList.toggle('unrecorded', Boolean(status && !status.recording && !status.recordingStarting));
      }
      el.classList.toggle('deleting', t.kind === 'live' && !!t.w.deleting);
      if (t.kind === 'live' && t.w.alert) el.classList.add('alert', `alert-${t.w.alert.kind}`);
      const tint = t.w.deleting ? '#ff6b6b' : t.w.watch ? WATCH_COLOR : t.w.remote ? remoteOf(t.w).color : '';
      if (el.style.getPropertyValue('--remote') !== tint) el.style.setProperty('--remote', tint);
      const title =
        t.kind === 'live'
          ? liveTabTitle(t.w)
          : t.kind === 'pending'
            ? `${t.w.name}\n${t.w.watch ? 'Connecting over SSH…' : t.w.remote ? `Joining ${remoteOf(t.w).label} ${remoteOf(t.w).noun} ${t.w.remote.host}…` : `Reopening in ${t.w.dir}…`}`
            : savedTabTitle(t.w);
      el.dataset.tip = title;
      if (tip?.el === el) showTip(el); // open: show the fresh facts
      const want = prev ? prev.nextSibling : toolbar.tabs.firstChild;
      if (want !== el) toolbar.tabs.insertBefore(el, want);
      prev = el;
    }
    // The browser tab counts the glowing ones.
    const glowing = tabs.filter((t) => t.kind === 'live' && t.w.alert).length;
    const pageTitle = glowing ? `(${glowing}) ${PAGE_TITLE}` : PAGE_TITLE;
    if (document.title !== pageTitle) document.title = pageTitle;
    // A new tab (made here or elsewhere, a machine still being made, a
    // dotted one tapped) is shown too; the active one wins.
    const active = tabs.find((t) => t.kind === 'live' && t.w.active)?.key ?? null;
    const fresh = shownKinds && tabs.findLast((t) => t.kind !== 'saved' && ![t.kind, 'live'].includes(shownKinds.get(t.key)))?.key;
    shownKinds = new Map(tabs.map((t) => [t.key, t.kind]));
    if (active !== shownActive) {
      shownActive = active;
      if (active && !clicked(active)) revealTab(tabEls.get(active));
    } else if (fresh && !clicked(fresh)) revealTab(tabEls.get(fresh));
    // The first live state and reopened windows may differ from the saved order.
    if (liveWindows.length && (syncLiveOrder || landed)) {
      syncLiveOrder = false;
      syncTmuxOrder();
    }
  }

  // The tooltip of a live tab: per pane, where it is, how long it has been
  // open and what runs there, coding agents by name. Fresh facts are asked
  // for whenever the pointer comes onto the tab.
  const watchWhat = (w) => w.watch.session ?? w.watch.command;
  function liveTabTitle(w) {
    const lines = [w.name];
    if (w.uid) lines.push(`dtmux ID: ${w.uid}`);
    if (w.alert) {
      const ago = duration(Math.max(0, Math.round(Date.now() / 1000 - w.alert.at)));
      lines.push(`${ALERT_WORDS[w.alert.kind]} ${ago} ago${w.alert.text && w.alert.kind !== 'bell' ? `: ${w.alert.text}` : ''}`);
    }
    if (w.deleting) lines.push(w.deleting === 'deleted' ? `Deleted the ${remoteOf(w).noun}; this tab closes in a moment.` : `Deleting the ${remoteOf(w).noun}…`);
    const info = tabInfo.get(w.id);
    if (w.watch) lines.push(`Watching ${watchWhat(w)} on ${w.watch.host} · read-only`);
    else if (w.remote) {
      // Up since the machine was made, not since the tab opened (making takes minutes).
      const since = info?.upSince ?? w.remote.upSince;
      const up = since ? `  ·  up ${duration(Math.max(0, Math.round(Date.now() / 1000 - since)))}` : '  ·  being made…';
      lines.push(`${remoteOf(w).label} ${remoteOf(w).noun} ${w.remote.host}${up}`, `Its shells run in the ${remoteOf(w).noun}'s own tmux.`);
    } else if (!info) lines.push('…');
    else {
      const age = (secs) => (secs == null ? null : duration(secs + Math.round((Date.now() - info.at) / 1000)));
      const several = info.panes.length > 1;
      for (const p of info.panes) {
        if (several) lines.push('');
        const open = age(p.openSecs);
        lines.push(`${several && p.active ? '▸ ' : ''}${p.dir}${open ? `  ·  open ${open}` : ''}`);
        if (p.running) {
          const ran = age(p.running.secs);
          lines.push(`${p.running.agent ?? p.running.what}${ran ? `  ·  running ${ran}` : ''}`);
        }
      }
    }
    if (w.tracked) {
      const status = tracking.get(w.uid);
      lines.push('', `Tracked · ${recordingText(status)}`);
      if (isStale(status)) lines.push(linkText(status));
      if (status) lines.push(`${isStale(status) ? 'Before that: ' : ''}${stateWord(status.state)}${status.summary ? `: ${withoutTicks(status.summary, { rules: status.model === 'rules' })}` : ''}`);
      const other = { terminal: 'terminal', summary: 'summary', split: 'split view' }[views.other(w.uid)];
      lines.push('', w.active ? `Drag to reorder · click for the ${other} · right-click for more` : `Drag to reorder · right-click for the ${other} and more`);
    } else lines.push('', 'Drag to reorder · right-click for more');
    return lines.join('\n');
  }
  function savedTabTitle(w) {
    if (w.watch)
      return [w.name, `Tap to watch ${watchWhat(w)} on ${w.watch.host} again`, '', 'Drag to reorder · right-click for more'].join('\n');
    if (w.remote)
      return [
        w.name,
        `${remoteOf(w).label} ${remoteOf(w).noun} ${w.remote.host}`,
        'Tap to join it again: its shells kept running there,',
        `unless it has been deleted since (${remoteOf(w).lifetime}).`,
        '',
        ...(w.tracked ? ['Tracked: its recording goes on there, and is caught up with.', ''] : []),
        'Drag to reorder · right-click for more',
      ].join('\n');
    const lines = [w.name, `${w.dir}${w.branch ? `  ·  ${w.branch}` : ''}`];
    if (w.agent) lines.push(`Tap to resume ${w.agent.name}:`, `  ${w.agent.command}`);
    else lines.push('Saved, not running. Tap to start it again there.');
    if (w.tracked) lines.push('Tracked: a new recording starts with it.');
    lines.push('', 'Drag to reorder · right-click for more');
    return lines.join('\n');
  }
  function duration(secs) {
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m`;
    return `${secs}s`;
  }

  // dtmux's own tooltip under a tab: shown after a short rest of the mouse,
  // updated in place when fresher facts arrive, gone on leave or press.
  // (The browser's title tooltip shows late, never updates, and not in
  // every browser.)
  const TIP_DELAY_MS = 350;
  let tip = null; // { el, box } while shown, { el, timer } while waiting
  function armTip(el) {
    hideTip();
    tip = { el, timer: setTimeout(() => showTip(el), TIP_DELAY_MS) };
  }
  function showTip(el) {
    if (!el.isConnected || draggingTab || tabMenu) return hideTip();
    clearTimeout(tip?.timer);
    const box = tip?.box ?? document.createElement('div');
    box.className = 'tab-tip';
    const [head, ...rest] = (el.dataset.tip || '').split('\n');
    const strong = document.createElement('strong');
    strong.textContent = head;
    box.replaceChildren(strong, ...rest.map((line) => {
      const div = document.createElement('div');
      div.textContent = line || '\u00a0';
      if (/^Drag to reorder/.test(line)) div.className = 'hint';
      return div;
    }));
    if (!box.isConnected) document.body.append(box);
    tip = { el, box };
    const r = el.getBoundingClientRect();
    const w = box.offsetWidth;
    box.style.left = `${Math.max(6, Math.min(r.left, innerWidth - w - 6))}px`;
    box.style.top = `${r.bottom + 6}px`;
  }
  function hideTip() {
    if (!tip) return;
    clearTimeout(tip.timer);
    tip.box?.remove();
    tip = null;
  }

  // The pointer press on a tab, for the click that may end it: { active, was
  // the tab in front; dismissed, did it close the tab menu; opened, did it
  // open one; hold, the timer of a finger's long press }.
  let press = null;
  const HOLD_MS = 500;
  let menuDismissed = null; // time stamp of the press that closed the tab menu
  function tabButton(key) {
    const b = document.createElement('button');
    b.dataset.key = key;
    b.addEventListener('pointerenter', (e) => {
      const t = tabItems.get(key);
      if (t?.kind === 'live') send({ t: 'info', w: t.w.id });
      if (e.pointerType === 'mouse') armTip(b);
    });
    b.addEventListener('pointerleave', () => hideTip());
    b.addEventListener('pointerdown', (e) => {
      tabDebug.event('pointerdown', { key, button: e.button, pointerType: e.pointerType, eventTime: e.timeStamp });
      hideTip();
      clearTimeout(press?.hold);
      const mine = (press = { active: Boolean(tabItems.get(key)?.w.active), dismissed: menuDismissed === e.timeStamp, opened: false, hold: null, x: e.clientX, y: e.clientY });
      const endDrag = startTabDrag(e, b, () => clearTimeout(mine.hold));
      if (e.pointerType === 'mouse' || !endDrag) return;
      // Not every browser sends contextmenu for a long press.
      mine.hold = setTimeout(() => {
        endDrag();
        if (press !== mine || mine.opened) return;
        mine.opened = true;
        // Below the finger, so lifting it is no tap on the menu.
        showTabMenu(key, e.clientX, b.getBoundingClientRect().bottom + 4);
      }, HOLD_MS);
    });
    b.addEventListener('pointermove', (e) => {
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 10) clearTimeout(press.hold);
    });
    b.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (press?.opened) return; // by the same long press
      clearTimeout(press?.hold);
      if (press) press.opened = true;
      showTabMenu(key, e.clientX, e.clientY);
    });
    // Held down, Enter would flip a tab back and forth.
    b.addEventListener('keydown', (e) => {
      if (e.repeat && e.target === b && (e.key === 'Enter' || e.key === ' ') && tabItems.get(key)?.w.tracked) e.preventDefault();
    });
    b.addEventListener('click', (e) => {
      const byKey = e.detail === 0 && document.activeElement === b;
      const { active = true, dismissed = false, opened = false } = (e.detail && press) || {};
      press = null;
      if (opened) return; // the end of a long press
      const t = tabItems.get(key);
      tabDebug.event('click', { key, kind: t?.kind, haveState, dispatchMs: Math.round(performance.now() - e.timeStamp) });
      if (!t || !haveState) {
        tabDebug.skipped({ key, reason: t ? 'waiting for state' : 'tab no longer present', socketState: ws?.readyState });
        return;
      }
      clickedTab = { key, at: Date.now() };
      if (t.kind === 'live' && flipsSummary(t.w, { active, asked: askedSwitch, menu: dismissed })) setView(t.w.uid, views.other(t.w.uid), { focus: !byKey });
      else if (t.kind === 'live') {
        requestTabSwitch(t.w.id, 'click');
        focusActive();
      } else if (t.kind === 'saved') {
        pending.set(key, t.w);
        setTimeout(() => {
          if (pending.delete(key)) {
            reportClientLog('pending-resume-timeout', { details: { id: key, name: t.w.name } });
            renderTabs(); // it never came: show it as saved again
          }
        }, 10000);
        send({ t: 'resume', id: key });
        renderTabs();
      }
    });
    return b;
  }

  // Drag a tab along the strip to move it. Pointer events, so it works with a
  // mouse, a pen or a finger. The tab follows the pointer; the others make room.
  // The tab moves in the DOM as it passes its neighbours, which drops any
  // pointer capture, so the drag listens on the window instead, and ends on
  // release, cancel or the window losing focus, wherever the pointer is then.
  // `settled`: called once it is a drag, or over. Returns what ends it early.
  function startTabDrag(e, el, settled = () => {}) {
    if (e.button !== 0 || !haveState || draggingTab) return;
    const strip = toolbar.tabs;
    const id = e.pointerId;
    const startX = e.clientX;
    const startLeft = el.offsetLeft;
    const slack = e.pointerType === 'mouse' ? 5 : 10; // a finger's tap is never quite still
    let moved = false;
    const move = (ev) => {
      if (ev.pointerId !== id) return;
      const dx = ev.clientX - startX;
      if (!moved) {
        if (Math.abs(dx) < slack) return;
        moved = true;
        settled();
        tabDebug.event('drag started', { key: el.dataset.key, dx });
        draggingTab = true;
        el.classList.add('dragging');
      }
      ev.preventDefault();
      ev.stopPropagation(); // the panes underneath see nothing of the drag
      const center = startLeft + dx + el.offsetWidth / 2;
      const before = [...strip.children].find((c) => c !== el && c.offsetLeft + c.offsetWidth / 2 > center) ?? null;
      if (el.nextSibling !== before && el !== before) strip.insertBefore(el, before);
      el.style.transform = `translateX(${startLeft + dx - el.offsetLeft}px)`;
    };
    const up = (ev) => {
      if (ev.pointerId === id) done();
    };
    const done = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', done);
      settled();
      if (!moved) return;
      // The click that may follow is the drop, not a tap.
      const eat = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      window.addEventListener('click', eat, true);
      setTimeout(() => window.removeEventListener('click', eat, true), 0);
      el.classList.remove('dragging');
      el.style.transform = '';
      draggingTab = false;
      const keys = [...strip.children].map((c) => c.dataset.key);
      const shown = new Set(keys);
      tabOrder = [...keys, ...tabOrder.filter((k) => !shown.has(k))];
      saveOrder();
      syncTmuxOrder();
      renderTabs();
      focusActive();
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', done);
    return done;
  }

  // Rename a tab in place: its label turns into a text field; Enter keeps
  // the name, Esc or an empty name keeps the old one.
  let renamingKey = null;
  function renameTab(key) {
    const t = tabItems.get(key);
    const b = tabEls.get(key);
    if (!t || !b) return;
    renamingKey = key;
    const input = document.createElement('input');
    input.className = 'tab-rename';
    input.value = t.w.name;
    input.spellcheck = false;
    input.size = Math.max(8, t.w.name.length + 2);
    b.replaceChildren(input);
    let done = false;
    const finish = (keep) => {
      if (done) return;
      done = true;
      const name = input.value.replace(/\s+/g, ' ').trim();
      renamingKey = null;
      b.textContent = keep && name ? name : t.w.name;
      if (keep && name && name !== t.w.name) send(t.kind === 'live' ? { t: 'rename', w: t.w.id, name } : { t: 'rename', id: key, name });
      focusActive();
    };
    for (const ev of ['pointerdown', 'click', 'dblclick']) input.addEventListener(ev, (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('input', () => (input.size = Math.max(8, input.value.length + 2)));
    input.addEventListener('blur', () => finish(true));
    setTimeout(() => {
      input.focus();
      input.select();
    });
  }

  // Right-click on a tab. Live: Disconnect saves the window and closes it, so
  // it turns dotted in place and a tap starts it again. Dotted: Reopen, or
  // Forget it for good.
  let tabMenu = null;
  function showTabMenu(key, x, y) {
    closeTabMenu();
    const t = tabItems.get(key);
    if (!t || !haveState || t.kind === 'pending') return;
    const rename = ['Rename…', 'Give this tab a name of your own', () => renameTab(key)];
    const copyItem = (label, text, done) => [label, text, async () => {
      try {
        await navigator.clipboard.writeText(text);
        showNotice(done);
      } catch {
        window.prompt(label, text);
      }
    }];
    const copyId = copyItem('Copy dtmux ID', t.w.uid, 'Copied the dtmux tab ID.');
    const dir = t.kind === 'live' && t.w.tracked && tracking.get(t.w.uid)?.dir;
    // Copied, and nothing else: a client has it only once somebody puts it there.
    const mcpConfig = () => JSON.stringify({ mcpServers: { 'dtmux-control': { command: 'dtmux', args: ['mcp', '--control', t.w.uid], ...(Object.keys(mcpEnv).length ? { env: mcpEnv } : {}) } } }, null, 2);
    const copyMcp = t.kind === 'live' && t.w.tracked && !t.w.remote && !t.w.watch
      ? [['Copy MCP control config', 'For an MCP client on this computer that you want to read and operate this tab, and no other. Copying turns nothing on', async () => {
          try {
            await navigator.clipboard.writeText(mcpConfig());
            showNotice(`Copied. A client with this configuration can read and operate only this tab. Nothing is turned on until you add it there.${Object.keys(mcpEnv).length ? ' Its env names the settings of this dtmux, so keep it.' : ''}`);
          } catch {
            window.prompt('Copy the MCP control config', mcpConfig());
          }
        }]]
      : [];
    if (t.w.deleting) return showMenu([copyId], x, y);
    const ghItem = t.w.remote
      ? [['gh…', `GitHub CLI on ${t.w.remote.host}: who it is logged in as; log it in with this computer's token, or out`, () => panels.showGh({ ...t, remoteInfo: remoteOf(t.w) })]]
      : [];
    showMenu(
      t.kind === 'live'
        ? [
            ...(t.w.tracked
              ? [
                  ...[
                    ['terminal', 'Show terminal', 'Go to this tab and show its terminal again'],
                    ['summary', 'Show summary', 'Go to this tab and show what it is doing in place of its terminal, which keeps running'],
                    ['split', 'Split view', 'Go to this tab and show its summary and a field for instructions beside the live terminal'],
                  ].filter(([view]) => view !== viewOf(t.w)).map(([view, label, title]) => [label, title, () => setView(t.w.uid, view)]),
                  null,
                ]
              : []),
            rename,
            copyId,
            ...(dir ? [copyItem('Copy recording folder', dir, 'Copied the recording’s folder.')] : []),
            ...copyMcp,
            ...ghItem,
            ...control.menuItems(t.w, lastState),
            null,
            [
              'Disconnect',
              t.w.watch
                ? 'Disconnect the watcher and keep the dotted tab'
                : t.w.remote
                  ? 'Close the ssh connection; the VM and its shells keep running, and tapping the dotted tab joins them again'
                  : 'Save this window and close it; a coding agent in it is closed first and resumes when you tap the dotted tab',
              () => {
                closingTabs.add(key);
                setTimeout(() => {
                  if (closingTabs.delete(key)) {
                    reportClientLog('disconnect-timeout', { details: { id: key, w: t.w.id, name: t.w.name } });
                    renderTabs();
                  }
                }, 10000);
                send({ t: 'disconnect', w: t.w.id });
                renderTabs();
              },
            ],
            t.w.remote
              ? deleteRemoteItem(t)
              : [
                  'Close',
                  t.w.watch ? 'Remove this watcher' : 'Close this window for good, ending what runs in it; no dotted tab is kept',
                  () => {
                    if (t.w.watch || confirm(`Close "${t.w.name}" for good?\n\nThe window, and everything running in it, ends; no dotted tab is kept.`))
                      send({ t: 'close', w: t.w.id });
                  },
                ],
          ]
        : [
            rename,
            null,
            [
              'Reopen',
              t.w.watch ? 'Reconnect the read-only viewer' : t.w.remote ? `Join ${t.w.remote.host} again` : `Start it again in ${t.w.dir}`,
              () => tabEls.get(key)?.click(),
            ],
            t.w.remote ? deleteRemoteItem(t) : ['Forget', 'Remove this dotted tab for good', () => send({ t: 'forget', id: key })],
          ],
      x,
      y,
    );
  }

  // The daemon issues the digits for a delete (see server/delete-codes.js) and
  // checks them again when the delete arrives; `then(code)` gets them.
  let deleteCodeAsk = null;
  function askDeleteCode(target, then) {
    deleteCodeAsk = (reply) => {
      if (reply.code) then(reply.code);
      else showNotice('Nothing to delete: this tab has no remote machine.', 'bad');
    };
    send({ t: 'delete-code', ...target });
  }

  // A remote tab has no Close: a tab gone for good takes its machine with
  // it, so the one item says so. Asks first.
  // Deleting a machine cannot be undone, so it takes typing the four digits
  // shown in the dialog, not just a press of Enter on a red button.
  // The digits and Enter are enough; Esc, Cancel or a click outside keep it.
  function confirmDelete(r, host, code, run) {
    document.querySelector('.confirm-delete')?.remove();
    const thing = r.fullNoun ?? r.noun;
    const shade = document.createElement('div');
    shade.className = 'confirm-delete';
    const box = document.createElement('div');
    box.className = 'box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const title = document.createElement('strong');
    title.textContent = `Delete ${r.label} ${thing} ${host}?`;
    const text = document.createElement('p');
    text.textContent = `To confirm deleting this ${thing} type in the following four digits below, and press "Confirm delete".`;
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'Everything on it is lost, and its tab goes away.';
    const digits = document.createElement('div');
    digits.className = 'digits';
    digits.textContent = code;
    const input = document.createElement('input');
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.maxLength = 4;
    input.placeholder = '····';
    input.setAttribute('aria-label', 'The four digits');
    const row = document.createElement('div');
    row.className = 'buttons';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.className = 'danger';
    ok.textContent = 'Confirm delete';
    ok.disabled = true;
    row.append(cancel, ok);
    box.append(title, text, digits, input, note, row);
    shade.append(box);
    document.body.append(shade);
    const close = () => {
      shade.remove();
      focusActive();
    };
    const matches = () => input.value.replace(/\D/g, '') === code;
    input.addEventListener('input', () => {
      ok.disabled = !matches();
      input.classList.toggle('wrong', input.value.replace(/\D/g, '').length >= 4 && !matches());
    });
    const confirm_ = () => {
      if (!matches()) return input.focus();
      close();
      run();
    };
    ok.addEventListener('click', confirm_);
    cancel.addEventListener('click', close);
    shade.addEventListener('mousedown', (e) => e.target === shade && close());
    box.addEventListener('keydown', (e) => {
      e.stopPropagation(); // not for the terminal or the page's own keys
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        confirm_();
      }
    });
    setTimeout(() => input.focus()); // after a menu hands focus back to the terminal
  }

  function deleteRemoteItem(t) {
    const r = remoteOf(t.w);
    const what = `${r.label} ${r.noun} ${t.w.remote.host}`;
    return [
      `Delete the ${r.noun}…`,
      t.kind === 'live' ? `Keep this terminal visible while ${what} is deleted` : `Delete ${what}; this tab goes with it`,
      () => {
        const target = t.kind === 'live' ? { w: t.w.id } : { id: t.key };
        askDeleteCode(target, (code) =>
          confirmDelete(r, t.w.remote.host, code, () => send({ t: t.kind === 'live' ? 'close' : 'forget', ...target, code })),
        );
      },
      '#ff6b6b',
    ];
  }

  // Right-click on `el`, or a long press on a touch screen, runs `open`.
  // `click`: a plain left click does too (the dtmux label has no other click).
  function onMenuGesture(el, open, { click = false } = {}) {
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    if (click) {
      el.addEventListener('click', (e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        e.preventDefault();
        open();
      });
    }
    let pressTimer = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      pressTimer = setTimeout(() => {
        pressTimer = null;
        open();
        const eat = (ev) => (ev.preventDefault(), ev.stopPropagation());
        window.addEventListener('click', eat, { capture: true, once: true });
      }, 500);
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, () => clearTimeout(pressTimer));
  }

  // A small menu at (x, y): items are [label, title, action, color?,
  // checked?], null for a separator, or an element of its own (which handles
  // its clicks itself, leaving the menu open). With any `checked` given,
  // every item gets a column for the checkmark.
  function showMenu(items, x, y) {
    closeTabMenu();
    hideTip();
    const menu = document.createElement('div');
    menu.className = 'tab-menu';
    menu.setAttribute('role', 'menu');
    const checkable = items.some((item) => item && item[4] !== undefined);
    for (const item of items) {
      if (!item) {
        menu.append(document.createElement('hr'));
        continue;
      }
      if (item instanceof Element) {
        menu.append(item);
        continue;
      }
      const [label, title, run, color, checked] = item;
      const b = document.createElement('button');
      b.textContent = label;
      if (checkable) {
        const mark = document.createElement('span');
        mark.className = 'check';
        mark.textContent = checked ? '✓' : '';
        b.prepend(mark);
      }
      if (checked !== undefined) {
        b.setAttribute('role', 'menuitemradio');
        b.setAttribute('aria-checked', String(checked));
      }
      b.title = title;
      if (color) b.style.color = color;
      if (!b.hasAttribute('role')) b.setAttribute('role', 'menuitem');
      // The lit row follows the pointer, so a focused row and a hovered
      // row are never two different rows.
      b.addEventListener('pointerenter', () => b.focus());
      b.addEventListener('click', () => {
        closeTabMenu();
        run();
        focusActive();
      });
      menu.append(b);
    }
    document.body.append(menu);
    // Keep it on screen.
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
    const away = (e) => {
      if (menu.contains(e.target)) return;
      menuDismissed = e.timeStamp;
      closeTabMenu();
    };
    const key_ = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeTabMenu();
        focusActive();
      }
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key_, true);
    window.addEventListener('blur', closeTabMenu);
    window.addEventListener('resize', closeTabMenu);
    tabMenu = {
      menu,
      off() {
        window.removeEventListener('pointerdown', away, true);
        window.removeEventListener('keydown', key_, true);
        window.removeEventListener('blur', closeTabMenu);
        window.removeEventListener('resize', closeTabMenu);
      },
    };
    if (!menu.contains(document.activeElement)) menu.querySelector('button')?.focus();
  }
  function closeTabMenu() {
    if (!tabMenu) return;
    tabMenu.off();
    tabMenu.menu.remove();
    tabMenu = null;
  }

  // Live windows in toolbar order.
  function liveInTabOrder() {
    const pos = new Map(tabOrder.map((k, i) => [k, i]));
    const at = (w) => pos.get(w.uid || w.id) ?? Infinity;
    return [...liveWindows].sort((a, b) => at(a) - at(b) || a.index - b.index);
  }

  // Ask tmux to number its windows in toolbar order, so prefix + digit and the
  // order saved on the next restart match what the toolbar shows.
  function syncTmuxOrder() {
    const want = liveInTabOrder().map((w) => w.id);
    const now = [...liveWindows].sort((a, b) => a.index - b.index).map((w) => w.id);
    if (want.join() !== now.join()) send({ t: 'reorder', ws: want });
  }

  // Page's own tab switch. Caught before any pane, so the program there never
  // sees Ctrl+PageUp / Ctrl+PageDown.
  function switchWindow(dir) {
    const order = liveInTabOrder();
    if (order.length < 2) return;
    const i = order.findIndex((w) => w.id === activeWindow);
    const next = order[(i + dir + order.length) % order.length];
    if (!next || next.id === activeWindow) return;
    requestTabSwitch(next.id, 'keyboard');
  }

  let askedSwitch = null; // { window, at, landed }, see flipsSummary
  function requestTabSwitch(window, source) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      tabDebug.skipped({ window, source, reason: 'socket is not open', socketState: ws?.readyState });
      return;
    }
    askedSwitch = { window, at: Date.now(), landed: false };
    // Two quick switches may coalesce into one state at the original tab.
    if (window !== activeWindow) control.suspend(LEFT);
    replay.close();
    askedSwitch = { window, at: Date.now(), landed: false };
    const trace = tabDebug.start(ws, window, activeWindow, source);
    send({ t: 'select-window', w: window, trace });
  }
  const eatWindowSwitch = (e) => {
    if (!windowSwitchDirection(e) || control.isOpen() || replay.holds(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'keydown' && !e.repeat) switchWindow(windowSwitchDirection(e));
  };
  window.addEventListener('keydown', eatWindowSwitch, true);
  window.addEventListener('keyup', eatWindowSwitch, true);

  // The prefix key arms tmux bindings: the next key is sent, with the prefix,
  // through tmux's key tables instead of to the pane.
  function keyHandler(e) {
    if (windowSwitchDirection(e)) return false;
    // Cmd+= / Cmd+- / Cmd+0: the text size. (The browser's zoom never saw
    // these: xterm.js took them, as keys for the program.)
    if (e.metaKey && !e.ctrlKey && !e.altKey && ['Equal', 'Minus', 'Digit0'].includes(e.code)) {
      if (e.type === 'keydown') {
        swallow(e);
        setTextSize(e.code === 'Digit0' ? DEFAULT_TEXT_SIZE : textSize() + (e.code === 'Equal' ? 1 : -1));
      }
      return false;
    }
    // Plain selection: Ctrl+C with text selected copies it (as Cmd+C does)
    // instead of interrupting; with nothing selected it interrupts as ever.
    const term = panes.get(activePane)?.term;
    if (plainSelect && e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyC' && term?.hasSelection()) {
      if (e.type === 'keydown') {
        navigator.clipboard.writeText(term.getSelection()).catch((err) => console.warn('copy failed', err));
        term.clearSelection();
      }
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && ['KeyC', 'KeyD'].includes(e.code) && panes.get(activePane)?.initializedOn !== ws) {
      e.preventDefault();
      return false;
    }
    if (e.type === 'keyup') return !swallowedKeyUps.delete(e.code);
    // Shift+Enter in a remote tab: the machine's tmux keeps a program's
    // request for enhanced keys (Claude Code's) to itself, so this terminal
    // would send a plain Enter. Send the enhanced Shift+Enter instead; the
    // machine's tmux passes it on (extended-keys, in DEFAULT_ATTACH).
    if (e.type === 'keydown' && e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !prefixArmed) {
      if (liveWindows.find((w) => w.id === activeWindow)?.remote && activePane) {
        e.preventDefault();
        send({ t: 'in', p: activePane, d: '\x1b[13;2u' });
        return false;
      }
    }
    // Cmd+Backspace in the form of a machine still to be made erases a word.
    // Elsewhere it stays what it was, a Backspace.
    if (e.type === 'keydown' && e.key === 'Backspace' && e.metaKey && !prefixArmed && activePane) {
      if (liveWindows.find((w) => w.id === activeWindow)?.remote?.host.startsWith('new-')) {
        swallow(e);
        send({ t: 'in', p: activePane, d: '\x17' });
        return false;
      }
    }
    if (e.type !== 'keydown' || !prefix) return true;
    const name = tmuxKeyName(e);
    if (prefixArmed) {
      if (name === null) return false; // a bare modifier; keep waiting
      swallow(e);
      setPrefixArmed(false);
      send({ t: 'keys', keys: [prefix, name] });
      return false;
    }
    if (name === prefix) {
      swallow(e);
      setPrefixArmed(true);
      return false;
    }
    return true;
  }
  function swallow(e) {
    e.preventDefault();
    swallowedKeyUps.add(e.code);
  }
  function setPrefixArmed(on) {
    prefixArmed = on;
    toolbar.setIndicator(on ? prefix : '');
  }

  function gridSize() {
    return {
      cols: Math.max(2, Math.floor(stage.clientWidth / cell.w)),
      rows: Math.max(2, Math.floor(stage.clientHeight / cell.h)),
    };
  }
  function refit() {
    if (haveState) renderSummaries();
    layoutPanes();
    sizeWindows();
    const g = gridSize();
    if (g.cols === grid.cols && g.rows === grid.rows) return;
    grid = g;
    send({ t: 'size', cols: g.cols, rows: g.rows });
  }
  let resizeTimer = null;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refit, 50);
  }).observe(stage);

  // A new cell size: the panes' boxes move and resize to it, and tmux hears
  // how many rows and columns fit now. Kept at the old cell size, the boxes
  // and tmux's row count would be too small for rows drawn taller, and the
  // last rows, the prompt among them, would be drawn below the pane, out of
  // sight.
  function relayout() {
    cell = measureCell(stage);
    if (lastState) applyState(lastState);
    refit();
  }
  // Moving the window to a screen of another pixel density, or zooming the
  // page, changes how tall xterm.js draws a row (15px at 2x, 16.2px at 0.8x)
  // without resizing the stage.
  (function watchPixelRatio() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      'change',
      () => {
        relayout();
        watchPixelRatio();
      },
      { once: true },
    );
  })();

  function setTextSize(n) {
    n = saveTextSize(n);
    if (n === cellFontSize) return;
    cellFontSize = n;
    for (const p of panes.values()) p.term.options.fontSize = n;
    relayout();
  }
  let cellFontSize = textSize();
  // The menu's text size row: − and + step it a pixel at a time and leave the
  // menu open; the percentage (of the default) goes back to 100%.
  function textSizeRow() {
    const row = document.createElement('div');
    row.className = 'menu-row';
    const label = document.createElement('span');
    label.textContent = 'Text size';
    const button = (text, title, step) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', () => {
        setTextSize(step === 0 ? DEFAULT_TEXT_SIZE : textSize() + step);
        show();
      });
      return b;
    };
    const smaller = button('−', 'Smaller text (Cmd+-)', -1);
    const pct = button('', `Back to 100%, ${DEFAULT_TEXT_SIZE}px (Cmd+0)`, 0);
    pct.className = 'pct';
    const larger = button('+', 'Larger text (Cmd+=)', 1);
    const show = () => {
      const n = textSize();
      pct.textContent = `${Math.round((n / DEFAULT_TEXT_SIZE) * 100)}%`;
      smaller.disabled = n <= TEXT_SIZE_MIN;
      larger.disabled = n >= TEXT_SIZE_MAX;
    };
    show();
    row.append(label, smaller, pct, larger);
    return row;
  }

  const WATCH_COLOR = '#65cf84';
  const newLocalWindow = () => send({ t: idle ? 'new-session' : 'new-window' });
  const newWindowButton = toolbar.addButton('+', newLocalWindow, {
    side: 'left',
    title: 'New tmux window · right-click for more',
  });

  // Right-click on + (or a long press) offers an SSH watcher and the remotes
  // from ~/.dtmux.yaml. Paid remotes ask before creating a machine.
  function setRemotes(list) {
    remotes = Array.isArray(list) ? list : [];
    renderTabs();
  }
  function showNewMenu() {
    if (newWindowButton.disabled) return;
    const r = newWindowButton.getBoundingClientRect();
    showMenu(
      [
        ['New window', 'A new tmux window on this machine', newLocalWindow],
        ['New tracked tab', 'A new local tab that is recorded from the start and summed up as it runs; its right-click menu shows the summary or a split view', () => send({ t: 'new-tracked' })],
        ['Watch remote tmux…', 'Connect over SSH to an existing tmux session in read-only mode', newWatch, WATCH_COLOR],
        ...(idle ? [] : remotes).flatMap((x) => [[
          x.asks ? `New ${x.label}…` : `New ${x.label} ${x.noun}${x.paid ? '…' : ''}`,
          `A new tab on a new ${x.label} ${x.noun}${x.plan ? ` (${x.plan})` : ''}, ${x.lifetime}`,
          () => newRemote(x.name),
          x.color,
        ], ...(x.trackable ? [[
          `New tracked ${x.label} ${x.noun}${x.paid ? '…' : ''}`,
          `The same, recorded on the ${x.noun} itself and summed up here: it goes on while this computer is asleep or offline, and catches up later`,
          () => newRemote(x.name, true),
          x.color,
        ]] : [])]),
      ],
      r.left,
      r.bottom + 4,
    );
  }
  onMenuGesture(newWindowButton, showNewMenu);
  // One wide, single-line field: a pasted SSH command fits on one line.
  // A refused input comes back here with the daemon's explanation, shown in
  // the dialog as selectable text (with a Copy button) beside the input.
  function newWatch(value = '', problem = '') {
    document.querySelector('.ask-watch')?.remove();
    const shade = document.createElement('div');
    shade.className = 'confirm-delete ask-watch';
    const box = document.createElement('div');
    box.className = 'box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const title = document.createElement('strong');
    title.textContent = 'Watch remote over SSH';
    const text = document.createElement('p');
    text.textContent = 'Paste an SSH command that attaches to tmux, or enter host/session. The tab is read-only.';
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = "ssh -t my-host 'tmux attach -r -t work'";
    input.setAttribute('aria-label', 'SSH command or host/session');
    input.value = typeof value === 'string' ? value : '';
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'The host must already be trusted and reachable with non-interactive SSH.';
    const error = document.createElement('pre');
    error.className = 'problem';
    error.textContent = problem;
    error.hidden = !problem;
    const row = document.createElement('div');
    row.className = 'buttons';
    const copy = document.createElement('button');
    copy.className = 'copy';
    copy.textContent = 'Copy error';
    copy.hidden = !problem;
    copy.addEventListener('click', () => {
      const done = () => (copy.textContent = 'Copied');
      navigator.clipboard?.writeText(problem).then(done, () => {
        getSelection().selectAllChildren(error);
        copy.textContent = 'Selected: press ⌘C';
      }) ?? getSelection().selectAllChildren(error);
    });
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.className = 'go';
    ok.textContent = 'Watch';
    row.append(copy, cancel, ok);
    box.append(title, text, input, error, note, row);
    shade.append(box);
    document.body.append(shade);
    const close = () => {
      shade.remove();
      focusActive();
    };
    const go = () => {
      const target = input.value.trim();
      if (!target) return input.focus();
      close();
      send({ t: 'new-watch', target });
    };
    ok.addEventListener('click', go);
    cancel.addEventListener('click', close);
    shade.addEventListener('mousedown', (e) => e.target === shade && close());
    box.addEventListener('keydown', (e) => {
      e.stopPropagation(); // not for the terminal or the page's own keys
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        go();
      }
    });
    setTimeout(() => {
      input.focus(); // after a menu hands focus back to the terminal
      if (problem) input.select();
    });
  }
  function newRemote(name, tracked = false) {
    const r = remotes.find((x) => x.name === name);
    if (!r) return;
    const ok =
      !r.paid ||
      confirm(
        `Make a new ${tracked ? 'tracked ' : ''}${r.label} ${r.noun}?\n\n${r.plan ? `Plan ${r.plan}; it` : 'It'} costs money while it exists and is ${r.lifetime}.\nMaking it takes a few minutes; the new tab shows how it goes.${tracked ? `\n\nWhat its terminal prints is recorded on the ${r.noun} and copied to this computer.` : ''}`,
      );
    if (ok) send({ t: 'new-remote', name, ...(tracked ? { tracked } : {}) });
    focusActive();
  }
  // The remote a tab's window is on, as configured (or a stand-in).
  const remoteOf = (w) =>
    remotes.find((r) => r.name === w.remote?.name) ?? {
      label: w.remote?.name ?? '',
      color: '#c58af9',
      noun: 'machine',
      lifetime: 'not in ~/.dtmux.yaml any more',
    };

  // Both restarts run the code on disk now. Soft: only dtmux restarts; tmux
  // and every shell keep running and the page reattaches. Full: the windows
  // are saved as dotted tabs and tmux ends with everything in it.
  function askRestart(t) {
    const asked = ws;
    send({ t });
    // A daemon older than this page (which is read fresh from disk) ignores
    // a restart it does not know.
    setTimeout(() => {
      if (ws !== asked || ws.readyState !== WebSocket.OPEN) return;
      const cmd = document.getElementById('status').dataset.startCmd || 'dtmux';
      showNotice(
        t === 'soft-restart'
          ? `This dtmux daemon is older than this page. Run in a terminal (tmux keeps running):\n${cmd} restart`
          : `This dtmux daemon is older than this page. Run in a terminal:\n${cmd} restart --full`,
        'bad',
      );
    }, 3000);
  }
  let canRestart = false; // connected to a daemon
  const restartItems = () => [
    ['Soft restart', 'Restart dtmux only: tmux and every shell keep running', () => askRestart('soft-restart')],
    [
      'Hard restart…',
      'Save the windows as dotted tabs and end tmux with every shell in it',
      () => {
        const ok = confirm(
          'Hard restart of dtmux?\n\nEvery shell and program in it ends. The windows are saved and come back as dotted tabs: tap one to reopen it.',
        );
        if (ok) askRestart('restart');
      },
    ],
  ];

  // Text selection. Smart: mouse events go to the program in the terminal
  // when it asks for them (tmux, vim, an agent's UI), so selecting is theirs.
  // Plain: the page selects text itself, instantly, for Cmd+C, whatever the
  // program wants; the wheel still goes to the program. Over a slow link (a
  // remote VM's tmux) plain is the one that feels right. Implemented as the
  // Option+drag xterm.js already offers: the press is handed on with Option.
  const SELECT_KEY = 'dtmux.plainSelect';
  let plainSelect = false;
  try {
    plainSelect = localStorage.getItem(SELECT_KEY) === '1';
  } catch {}
  function setPlainSelect(on) {
    plainSelect = on;
    try {
      localStorage.setItem(SELECT_KEY, plainSelect ? '1' : '0');
    } catch {}
  }
  const selectItems = () => [
    [
      'Mouse integration',
      'Programs that use the mouse (tmux, vim, agents) get clicks and drags. Option+drag still selects text.',
      () => setPlainSelect(false),
      '',
      !plainSelect,
    ],
    [
      'Mouse selection',
      'Dragging selects text here, instantly, for Cmd+C; programs get no clicks.',
      () => setPlainSelect(true),
      '',
      plainSelect,
    ],
  ];

  // A click or a right-click on the dtmux label (or a long press): how
  // selecting works, the text size, and the restarts.
  const statusEl = document.getElementById('status');
  function showStatusMenu() {
    const r = statusEl.getBoundingClientRect();
    const settingsItem = ['Settings…', 'gh, the container runtimes, and the connectors', () => panels.showSettings()];
    const items = [...selectItems(), null, textSizeRow(), null, ...(canNotify() ? [notifyItem()] : []), settingsItem, ...(canRestart ? [null, ...restartItems()] : [])];
    const commit = statusEl.dataset.commit;
    if (commit) {
      const version = document.createElement('div');
      version.className = 'menu-commit';
      version.textContent = commit;
      items.unshift(version, null);
    }
    showMenu(items, r.right, r.bottom + 4);
  }
  onMenuGesture(statusEl, showStatusMenu, { click: true });
  // The press, the movement and the release of a drag all go with Option,
  // or the program still gets the motion (and the selection is cut short).
  // Plain hover motion over a terminal too: programs get no mouse at all.
  // In smart mode, a click with Cmd is taken the same way, so Cmd+click opens
  // a link even under a program that wants the mouse (as in iTerm).
  let plainDrag = false;
  const overTerminal = (e) => e.target instanceof Element && e.target.closest('.tmux-pane .xterm-screen');
  const forceSelect = (e) => {
    if (!e.isTrusted || e.altKey) return;
    if (e.type === 'mousedown') {
      if (e.button !== 0 || !overTerminal(e) || !(plainSelect || e.metaKey || inPane(e.target))) return;
      plainDrag = true;
    } else if (!plainDrag && !((plainSelect || inPane(e.target)) && overTerminal(e))) return;
    if (e.type === 'mouseup') plainDrag = false;
    e.stopImmediatePropagation();
    e.preventDefault();
    // The press goes to the terminal (with Option, so xterm.js selects). The
    // movement and release go to the document, where the selection follows
    // them, and to the screen layer without bubbling, where links are found
    // (hover) and opened (a click). The terminal element, which reports the
    // mouse to the program, never sees them.
    const init = { ...pick(e), altKey: true, cancelable: true };
    if (e.type === 'mousedown') e.target.dispatchEvent(new MouseEvent(e.type, { ...init, bubbles: true }));
    else {
      const screen = e.target instanceof Element ? e.target.closest('.tmux-pane .xterm-screen') : null;
      screen?.dispatchEvent(new MouseEvent(e.type, { ...init, bubbles: false }));
      document.dispatchEvent(new MouseEvent(e.type, { ...init, bubbles: true }));
    }
    // Taking over the press keeps the terminal from taking the focus; give
    // it, so Cmd+C reaches the terminal that has the selection.
    if (e.type === 'mousedown') {
      const id = [...panes].find(([, p]) => p.el.contains(e.target))?.[0];
      panes.get(id)?.term.focus();
    }
  };
  const pick = (e) => ({
    clientX: e.clientX,
    clientY: e.clientY,
    screenX: e.screenX,
    screenY: e.screenY,
    button: e.button,
    buttons: e.buttons,
    detail: e.detail,
    shiftKey: e.shiftKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    view: window,
  });
  for (const type of ['mousedown', 'mousemove', 'mouseup']) window.addEventListener(type, forceSelect, true);

  connect();
  window.tmuxPanes = panes; // for debugging from the console
  return { panes };
}

// Character cell size in CSS pixels, as xterm.js renders it.
function measureCell(parent) {
  const el = document.createElement('div');
  el.style.cssText = 'position:absolute;visibility:hidden;width:400px;height:200px';
  parent.append(el);
  const term = createTerminal({ cols: 10, rows: 5, openExternal() {} });
  term.open(el);
  // xterm.js has no public API for the cell size. Its CSS cell size is the
  // whole terminal's height rounded to a CSS pixel, divided by the rows: for
  // this probe's 5 rows that is off by up to a tenth of a pixel per row, a
  // few pixels over a full screen of rows, which then hang below the pane.
  // The device-pixel cell, which every row is drawn at, is exact.
  const { width, height } = term._core._renderService.dimensions.device.cell;
  term.dispose();
  el.remove();
  return { w: width / devicePixelRatio, h: height / devicePixelRatio };
}
