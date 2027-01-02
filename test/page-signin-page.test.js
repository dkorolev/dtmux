import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakePage } from './fake-dom.js';
import { formatCode, crockfordEncode } from '../public/page-code.js';

function installPage({ storage = true } = {}) {
  const document = fakePage();
  const listeners = {};
  document.addEventListener = (type, fn) => (listeners[type] ??= []).push(fn);
  document.removeEventListener = (type, fn) => {
    listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn);
  };
  document.fire = (type) => listeners[type]?.slice().forEach((fn) => fn({ type }));
  const terminal = document.createElement('main');
  terminal.id = 'terminal';
  document.body.append(terminal);
  document.getElementById = (id) => (id === 'terminal' ? terminal : null);
  const store = new Map();
  globalThis.localStorage = storage
    ? {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => store.set(key, String(value)),
        removeItem: (key) => store.delete(key),
      }
    : {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('blocked'); },
        removeItem() { throw new Error('blocked'); },
      };
  const windowListeners = {};
  globalThis.window = {
    addEventListener: (type, fn) => (windowListeners[type] ??= []).push(fn),
    removeEventListener: (type, fn) => {
      windowListeners[type] = (windowListeners[type] ?? []).filter((item) => item !== fn);
    },
  };
  return { document, terminal, store, windowListeners, listeners };
}

async function loadSignin() {
  return import(`../public/page-signin.js?n=${Math.random()}`);
}

async function shownCode(terminal) {
  for (let i = 0; i < 50 && !terminal.textContent.includes('-'); i++) await new Promise((r) => setTimeout(r, 10));
  const code = terminal.textContent.match(/[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}/)?.[0];
  assert.ok(code, terminal.textContent);
  return code;
}

// These two come first: a page of an earlier test that still waits for its
// code would draw into the page of a later one.
test('the code screen copies the code, and its install note opens in place and stays open', async () => {
  const page = installPage();
  let status = 403;
  globalThis.fetch = async () => ({ ok: false, status });
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (text) => copied.push(text) } }, configurable: true });
  const { ensureSignedIn } = await loadSignin();
  ensureSignedIn(() => {});
  const code = await shownCode(page.terminal);
  const find = (name) => page.terminal.all((node) => String(node.className).split(' ')[0] === name)[0];
  const box = find('page-signin');

  // The code is there twice: large, and in the drawing of the terminal after the command.
  assert.equal(find('page-signin-code').textContent, code);
  assert.equal(find('page-signin-term').textContent, `$ dtmux allow\nType the code the page shows: ${code}`);
  assert.match(find('page-signin-line').textContent, /^Run dtmux allow in a terminal on the computer hosting this service and type this code, as drawn\.$/);

  const copy = find('page-signin-copy');
  await copy.fire('click');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(copied, [code]);
  assert.equal(copy.classList.contains('done'), true);
  assert.equal(find('page-signin-said').textContent, 'Copied');
  assert.equal(find('page-signin-line').attributes.role, 'status');
  assert.equal(find('page-signin-ask').attributes['aria-controls'], find('page-signin-note').id);

  const ask = find('page-signin-ask');
  const note = find('page-signin-note');
  assert.equal(note.classList.contains('open'), false);
  assert.match(note.textContent, /dtmux is open source/);
  assert.match(note.textContent, /npm install && npm link/);
  ask.fire('click');
  assert.equal(note.classList.contains('open'), true);
  assert.equal(ask.attributes['aria-expanded'], 'true');

  // The line changes while the page waits. The screen is not built again.
  status = 404;
  for (let i = 0; i < 100 && !/Restart dtmux/.test(page.terminal.textContent); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(find('page-signin-line').textContent, /^Restart dtmux/);
  assert.equal(find('page-signin'), box);
  assert.equal(find('page-signin-note').classList.contains('open'), true);
  assert.equal(page.terminal.textContent.split(code).length - 1, 2);
  ask.fire('click');
  assert.equal(note.classList.contains('open'), false);
});

test('a code that cannot be copied leaves the button as it was', async () => {
  const page = installPage();
  globalThis.fetch = async () => ({ ok: false, status: 403 });
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => Promise.reject(new Error('denied')) } }, configurable: true });
  const { ensureSignedIn } = await loadSignin();
  ensureSignedIn(() => {});
  await shownCode(page.terminal);
  const copy = page.terminal.all((node) => node.className === 'page-signin-copy')[0];
  await copy.fire('click');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(copy.classList.contains('done'), false);
});

test('the code screen shows a code, and a claim that races a storage event launches once', async () => {
  const page = installPage();
  let release;
  const claimed = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: () => claimed,
  });
  const { ensureSignedIn } = await loadSignin();
  let launches = 0;
  ensureSignedIn(() => launches++);
  const code = await shownCode(page.terminal);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(launches, 0);

  for (const fn of page.windowListeners.storage ?? []) fn({ key: 'dtmux.pageSecret', newValue: 'a'.repeat(64) });
  release({ secret: 'b'.repeat(64) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(launches, 1);
  assert.equal(page.terminal.textContent, '');
  assert.equal((page.windowListeners.storage ?? []).length, 0);
});

test('a hidden tab that receives the secret launches only when it becomes visible', async () => {
  const page = installPage();
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  const { ensureSignedIn } = await loadSignin();
  let launches = 0;
  ensureSignedIn(() => launches++);
  await shownCode(page.terminal);
  page.document.visibilityState = 'hidden';
  page.document.fire('visibilitychange');
  for (const fn of page.windowListeners.storage ?? []) fn({ key: 'dtmux.pageSecret', newValue: 'c'.repeat(64) });
  assert.equal(launches, 0);
  page.document.visibilityState = 'visible';
  page.document.fire('visibilitychange');
  assert.equal(launches, 1);
});

test('a stored secret in a hidden tab launches only when the tab becomes visible', async () => {
  const page = installPage();
  page.store.set('dtmux.pageSecret', 'd'.repeat(64));
  page.document.visibilityState = 'hidden';
  const { ensureSignedIn } = await loadSignin();
  let launches = 0;
  ensureSignedIn(() => launches++);
  assert.equal(launches, 0);
  page.document.visibilityState = 'visible';
  page.document.fire('visibilitychange');
  assert.equal(launches, 1);
});

test('a 404 keeps polling, survives a long hide, and a later claim succeeds', async () => {
  const page = installPage();
  let status = 404;
  globalThis.fetch = async () => {
    if (status === 404) return { ok: false, status: 404, json: async () => ({}) };
    if (status === 403) return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ secret: 'e'.repeat(64) }) };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const { ensureSignedIn } = await loadSignin();
    let launches = 0;
    ensureSignedIn(() => launches++);
    const code = await shownCode(page.terminal);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(page.terminal.textContent, /Restart dtmux/);
    assert.equal(page.terminal.textContent.includes(code), true);

    page.document.visibilityState = 'hidden';
    page.document.fire('visibilitychange');
    now += 120_000;
    page.document.visibilityState = 'visible';
    page.document.fire('visibilitychange');
    await new Promise((r) => setTimeout(r, 30));
    assert.match(page.terminal.textContent, /Restart dtmux/);
    assert.equal(page.terminal.textContent.includes('Run dtmux allow again'), false);

    status = 403;
    await new Promise((r) => setTimeout(r, 3200));
    assert.match(page.terminal.textContent, /Run dtmux allow/);
    assert.equal(page.terminal.textContent.includes(code), true);

    status = 200;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(launches, 1);
  } finally {
    Date.now = realNow;
  }
});

test('a lost claim body shows the lapse hint and keeps the code', async () => {
  const page = installPage();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error('body lost');
    },
  });
  const { ensureSignedIn } = await loadSignin();
  ensureSignedIn(() => {});
  const code = await shownCode(page.terminal);
  await new Promise((r) => setTimeout(r, 30));
  assert.match(page.terminal.textContent, /may have lapsed/);
  assert.equal(page.terminal.textContent.includes(code), true);
});

test('blocked storage says why the code is asked again', async () => {
  const page = installPage({ storage: false });
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  const { ensureSignedIn } = await loadSignin();
  ensureSignedIn(() => {});
  await shownCode(page.terminal);
  assert.match(page.terminal.textContent, /not keeping the sign-in/);
});

test('the shown code is the one derived from the S the page sent', async () => {
  const page = installPage();
  let sent = null;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(init.body).s;
    return { ok: false, status: 403, json: async () => ({}) };
  };
  const { ensureSignedIn } = await loadSignin();
  ensureSignedIn(() => {});
  const code = await shownCode(page.terminal);
  assert.ok(sent);
  const raw = Uint8Array.from(atob(sent), (c) => c.charCodeAt(0));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
  assert.equal(code, formatCode(crockfordEncode(hash.subarray(0, 10))));
});
