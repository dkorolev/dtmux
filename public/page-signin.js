// Browser sign-in. The long-lived secret lives in localStorage, which is
// scoped to this origin and port. With no secret the page shows a code and
// waits for `dtmux allow`.
import { crockfordEncode, formatCode } from './page-code.js';

export const AUTH_CODE = 4003; // keep in sync with server/app.js
const KEY = 'dtmux.pageSecret';
const CODE_TTL_MS = 120_000;
const ASK = 'Run dtmux allow in a terminal and type this code.';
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

function showCodeScreen(code, line) {
  const main = document.getElementById('terminal');
  main.replaceChildren();
  const box = document.createElement('div');
  box.className = 'page-signin';
  const shown = document.createElement('p');
  shown.className = 'page-signin-code';
  shown.textContent = code;
  const text = document.createElement('p');
  text.textContent = line;
  box.append(shown, text);
  main.append(box);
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

  const askLine = kept ? ASK : 'This browser is not keeping the sign-in, so it asks again after a reload. Run dtmux allow in a terminal and type this code.';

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
