// Browser sign-in. The long-lived secret lives in localStorage, which is
// scoped to this origin and port. With no secret the page shows a code and
// waits for `dtmux allow`.
import { crockfordEncode, formatCode } from './page-code.js';

export const AUTH_CODE = 4003; // keep in sync with server/app.js
const KEY = 'dtmux.pageSecret';
const CODE_TTL_MS = 120_000;
const ASK = 'Run dtmux allow in a terminal on the computer hosting this service and type this code, as drawn.';
const LAPSED = 'A code typed meanwhile may have lapsed. Run dtmux allow again and type this code.';
const RESTART = 'Restart dtmux. This page keeps checking.';

let memory = null;

function storageWorks() {
  try {
    const probe = 'dtmux.pageSecret.probe';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

export function getPageSecret() {
  if (memory) return memory;
  try {
    const stored = localStorage.getItem(KEY);
    if (stored) memory = stored;
  } catch {}
  return memory;
}

export function setPageSecret(secret) {
  memory = secret;
  try {
    localStorage.setItem(KEY, secret);
  } catch {}
}

export function clearPageSecret() {
  memory = null;
  try {
    localStorage.removeItem(KEY);
  } catch {}
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// The sign-in screen: the code with a button that copies it, a drawing of
// the terminal the code is typed into, one line of what to do, and how to
// get dtmux. It is built once for a code. Later calls change only the line,
// so an open install note stays open and nothing moves.
let screen = null;
let toolbarWas = null;
function showCodeScreen(code, line) {
  const main = document.getElementById('terminal');
  if (screen && screen.code === code && screen.box.parentElement === main) {
    // The same words again are not written again, so a screen reader hears a change once.
    if (screen.line.textContent !== line) screen.line.textContent = line;
    return;
  }
  // The toolbar has nothing to connect to yet.
  const state = document.getElementById('status');
  if (state && !toolbarWas) {
    toolbarWas = { text: state.textContent, title: state.title };
    state.textContent = 'not signed in';
    state.title = 'not signed in';
  }
  main.replaceChildren();
  const box = el('div', 'page-signin');
  const lineEl = el('span', 'page-signin-line', line);
  lineEl.setAttribute('role', 'status');
  if (!code) {
    box.append(lineEl);
    main.append(box);
    screen = { code, box, line: lineEl };
    return;
  }

  const row = el('div', 'page-signin-row');
  const copy = el('button', 'page-signin-copy');
  copy.type = 'button';
  copy.title = 'Copy the code';
  copy.setAttribute('aria-label', 'Copy the code');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      return;
    }
    copy.classList.add('done');
    said.textContent = 'Copied';
    const timer = setTimeout(() => {
      copy.classList.toggle('done', false);
      said.textContent = '';
    }, 1200);
    timer.unref?.();
  });
  // Seen by nobody, read out by a screen reader when the copy worked.
  const said = el('span', 'page-signin-said');
  said.setAttribute('role', 'status');
  row.append(el('span', 'page-signin-code', code), copy, said);

  // A drawing, not a terminal: it takes no input and no focus.
  const drawn = el('div', 'page-signin-term');
  drawn.setAttribute('aria-hidden', 'true');
  const bar = el('div', 'page-signin-term-bar');
  bar.append(el('i'), el('i'), el('i'));
  const lines = el('pre');
  lines.append(el('u', '', '$'), el('span', '', ' '), el('b', '', 'dtmux allow'), el('span', '', '\nType the code the page shows: '), el('b', '', code), el('span', 'page-signin-caret'));
  drawn.append(bar, lines);

  const status = el('p', 'page-signin-status');
  const waiting = el('span', 'page-signin-wait');
  waiting.append(el('i'), el('span', '', 'Waiting'));
  status.append(lineEl, waiting);

  // The note opens into room that is always kept for it.
  const install = el('div', 'page-signin-install');
  const ask = el('button', 'page-signin-ask');
  ask.type = 'button';
  ask.setAttribute('aria-expanded', 'false');
  ask.setAttribute('aria-controls', 'page-signin-note');
  const tri = el('span', 'page-signin-tri', '▸');
  tri.setAttribute('aria-hidden', 'true');
  ask.append(tri, el('span', '', ' No '), el('code', '', 'dtmux'), el('span', '', ' command?'));
  const note = el('div', 'page-signin-note');
  note.id = 'page-signin-note';
  note.append(
    el('p', '', 'You most likely have it, since this page is served by it. dtmux is open source:'),
    el('pre', '', 'git clone https://github.com/dkorolev/dtmux\ncd dtmux && npm install && npm link\ndtmux'),
  );
  ask.addEventListener('click', () => {
    const open = !note.classList.contains('open');
    note.classList.toggle('open', open);
    ask.setAttribute('aria-expanded', String(open));
  });
  install.append(ask, note);

  box.append(el('h1', '', 'Sign this browser in'), row, drawn, status, install);
  main.append(box);
  screen = { code, box, line: lineEl };
}

async function makeChallenge() {
  const s = crypto.getRandomValues(new Uint8Array(32));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', s));
  const code = formatCode(crockfordEncode(hash.subarray(0, 10)));
  return { s, code };
}

function postClaim(s) {
  let bin = '';
  for (const b of s) bin += String.fromCharCode(b);
  return fetch('/dtmux/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ s: btoa(bin) }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function readClaimBody(res) {
  let timer;
  try {
    return await Promise.race([
      res.json(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('claim body timeout')), 10_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function whenVisible(ready) {
  if (document.visibilityState !== 'hidden') {
    ready();
    return;
  }
  const wake = () => {
    if (document.visibilityState === 'hidden') return;
    document.removeEventListener('visibilitychange', wake);
    ready();
  };
  document.addEventListener('visibilitychange', wake);
}

// Calls `ready` once this browser has the secret. A stored secret that the
// daemon refuses comes back here through a reload. A hidden tab waits until
// it is visible before it launches.
export function ensureSignedIn(ready) {
  if (getPageSecret()) {
    whenVisible(ready);
    return;
  }
  startChallenge(ready);
}

function startChallenge(ready) {
  let stopped = false;
  let launched = false;
  let hiddenAt = 0;
  let code = '';
  let waitingForDaemon = false;
  const kept = storageWorks();

  const launch = () => {
    if (launched || !stopped) return;
    if (document.visibilityState === 'hidden') return;
    launched = true;
    screen = null;
    const state = document.getElementById('status');
    if (state && toolbarWas) Object.assign(state, { textContent: toolbarWas.text, title: toolbarWas.title });
    toolbarWas = null;
    document.getElementById('terminal')?.replaceChildren();
    ready();
  };

  // One completion for the claim and for the storage event. A hidden tab
  // keeps the secret and launches when it becomes visible.
  const finish = (secret) => {
    if (stopped) return;
    stopped = true;
    window.removeEventListener('storage', onStorage);
    document.removeEventListener('visibilitychange', onVisible);
    if (secret) setPageSecret(secret);
    if (document.visibilityState === 'hidden') {
      const wake = () => {
        if (document.visibilityState === 'hidden') return;
        document.removeEventListener('visibilitychange', wake);
        launch();
      };
      document.addEventListener('visibilitychange', wake);
      return;
    }
    launch();
  };

  const onStorage = (event) => {
    if (event.key !== KEY || !event.newValue) return;
    memory = event.newValue;
    finish(null);
  };

  const onVisible = () => {
    if (document.visibilityState === 'hidden') {
      if (!hiddenAt) hiddenAt = Date.now();
      return;
    }
    if (stopped) {
      launch();
      return;
    }
    if (!waitingForDaemon && hiddenAt && Date.now() - hiddenAt >= CODE_TTL_MS && code) showCodeScreen(code, LAPSED);
    hiddenAt = 0;
  };

  window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisible);

  const askLine = kept ? ASK : 'This browser is not keeping the sign-in, so it asks again after a reload. Run dtmux allow in a terminal on the computer hosting this service and type this code, as drawn.';

  makeChallenge().then(async ({ s, code: shown }) => {
    if (stopped) return;
    code = shown;
    showCodeScreen(code, askLine);
    while (!stopped) {
      if (document.visibilityState === 'hidden') {
        if (!hiddenAt) hiddenAt = Date.now();
        await new Promise((resolve) => {
          const wake = () => {
            if (document.visibilityState !== 'hidden') {
              document.removeEventListener('visibilitychange', wake);
              resolve();
            }
          };
          document.addEventListener('visibilitychange', wake);
        });
        if (stopped) return;
        if (!waitingForDaemon && hiddenAt && Date.now() - hiddenAt >= CODE_TTL_MS) showCodeScreen(code, LAPSED);
        hiddenAt = 0;
        continue;
      }
      let res = null;
      try {
        res = await postClaim(s);
      } catch {
        if (!stopped && code && !waitingForDaemon) showCodeScreen(code, LAPSED);
      }
      if (stopped) return;
      if (res?.status === 404) {
        waitingForDaemon = true;
        showCodeScreen(code, RESTART);
      } else if (res) {
        if (waitingForDaemon) {
          waitingForDaemon = false;
          showCodeScreen(code, askLine);
        }
        if (res.ok) {
          let body = null;
          try {
            body = await readClaimBody(res);
          } catch {
            if (!stopped && code && !waitingForDaemon) showCodeScreen(code, LAPSED);
          }
          if (stopped) return;
          if (typeof body?.secret === 'string' && body.secret) {
            finish(body.secret);
            return;
          }
          if (!stopped && code && !waitingForDaemon) showCodeScreen(code, LAPSED);
        }
      }
      await new Promise((r) => {
        const timer = setTimeout(r, waitingForDaemon ? 3000 : 400);
        timer.unref?.();
      });
    }
  }).catch(() => {
    if (!stopped) showCodeScreen('', 'This browser could not start the sign-in. Reload the page.');
  });
}
