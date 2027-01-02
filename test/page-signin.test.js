import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

// A private tmux server, and a throwaway home so a shell test cannot run the
// person's own startup files. The default socket and HOME are the live ones.
const tmuxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-signin-tmux-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-signin-home-'));
const socket = `dtmux-test-signin-${process.pid}`;
Object.assign(process.env, {
  HOME: home,
  SHELL: '/bin/sh',
  ENV: '',
  TMUX_TMPDIR: tmuxRoot,
  DTMUX_TMUX_SOCKET: socket,
  DTMUX_TMUX_BIN: 'tmux',
});
await import('./temp-state.js');

const { AUTH_CODE, startServer } = await import('../server/app.js');
const { codeFromS, secretFile, writeCodeFile, codeFile } = await import('../server/page-auth.js');
const { pageFingerprint } = await import('../server/assets.js');
const { pageSecret } = await import('./ws-auth.js');

const root = path.dirname(fileURLToPath(import.meta.url));
const killTmux = () => spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
test.after(() => {
  killTmux();
  fs.rmSync(tmuxRoot, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function request(port, { method = 'GET', path: reqPath, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withServer(t) {
  const { server, wss } = await startServer({ port: 0 });
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    killTmux();
  });
  return server.address().port;
}

test('the page secret is private, and localhost is redirected to 127.0.0.1', async (t) => {
  const port = await withServer(t);
  assert.equal(fs.statSync(secretFile()).mode & 0o777, 0o600);
  assert.match(pageSecret(), /^[0-9a-f]{64}$/);

  const redirected = await request(port, { path: '/?session=other', headers: { Host: `localhost:${port}` } });
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.location, `http://127.0.0.1:${port}/?session=other`);

  const forwarded = await request(port, { path: '/', headers: { Host: 'localhost:9' } });
  assert.equal(forwarded.status, 302);
  assert.equal(forwarded.headers.location, 'http://127.0.0.1:9/');
});

test('a claim needs the page origin and the matching S, and a wrong S leaves the code', async (t) => {
  const port = await withServer(t);
  const s = Buffer.alloc(32, 9);
  const origin = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
  const body = JSON.stringify({ s: s.toString('base64') });

  writeCodeFile(codeFile(), codeFromS(s), Date.now());
  const noOrigin = await request(port, { method: 'POST', path: '/dtmux/claim', headers: { 'Content-Type': 'application/json' }, body });
  assert.equal(noOrigin.status, 403);
  assert.equal(fs.existsSync(codeFile()), true, 'a missing Origin does not consume the pending code');

  const wrong = await request(port, {
    method: 'POST',
    path: '/dtmux/claim',
    headers: origin,
    body: JSON.stringify({ s: Buffer.alloc(32, 1).toString('base64') }),
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body, 'no');
  assert.equal(fs.existsSync(codeFile()), true);

  const claimed = await request(port, { method: 'POST', path: '/dtmux/claim', headers: origin, body });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(claimed.body).secret, pageSecret());
  assert.equal(fs.existsSync(codeFile()), false);
});

test('eight unfinished claims do not block a matching claim, and a stalled body is closed', async (t) => {
  const port = await withServer(t);
  const s = Buffer.alloc(32, 9);
  const origin = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
  const hold = () => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/dtmux/claim',
      method: 'POST',
      headers: { Host: `127.0.0.1:${port}`, ...origin, 'Content-Length': '80' },
    });
    req.on('error', () => {});
    req.write('{');
    return req;
  };
  const holders = [];
  for (let i = 0; i < 8; i++) holders.push(hold());
  writeCodeFile(codeFile(), codeFromS(s), Date.now());
  const claimed = await request(port, {
    method: 'POST',
    path: '/dtmux/claim',
    headers: origin,
    body: JSON.stringify({ s: s.toString('base64') }),
  });
  assert.equal(claimed.status, 200);
  assert.equal(JSON.parse(claimed.body).secret, pageSecret());
  for (const req of holders) req.destroy();

  const started = Date.now();
  const stalled = hold();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stalled claim stayed open')), 4000);
    stalled.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1500, `closed too soon: ${elapsed}ms`);
  assert.ok(elapsed < 3500, `closed too late: ${elapsed}ms`);
});

test('a WebSocket attaches only after the secret, and a wrong secret closes with the sign-in code', async (t) => {
  const port = await withServer(t);
  const url = `ws://127.0.0.1:${port}/ws?mode=shell&cols=80&rows=24`;
  const origin = { Origin: `http://127.0.0.1:${port}` };

  const refused = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin });
    const frames = [];
    ws.once('error', reject);
    ws.on('message', (raw) => frames.push(String(raw)));
    ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', secret: '0'.repeat(64) })));
    ws.once('close', (code) => resolve({ code, frames }));
  });
  assert.equal(refused.code, AUTH_CODE);
  assert.deepEqual(refused.frames, []);

  const attached = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin });
    const timer = setTimeout(() => reject(new Error('no shell product')), 5000);
    let sawAuth = false;
    let out = '';
    let done = false;
    ws.once('error', reject);
    ws.once('close', () => {
      if (done) return;
      clearTimeout(timer);
      reject(new Error(sawAuth ? 'closed before the shell result' : 'closed before auth-ok'));
    });
    ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', secret: pageSecret() })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (!sawAuth && msg.t !== 'auth-ok') {
        clearTimeout(timer);
        reject(new Error('output before auth-ok'));
        return;
      }
      if (msg.t === 'auth-ok') {
        sawAuth = true;
        ws.send(JSON.stringify({ t: 'in', d: 'echo DTMUX_RESULT_$((6*7))\n' }));
        return;
      }
      if (msg.t === 'out') {
        out += msg.d;
        const lines = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        if (lines.includes('DTMUX_RESULT_42')) {
          done = true;
          clearTimeout(timer);
          ws.close();
          resolve(true);
        }
      }
    });
  });
  assert.equal(attached, true);
});

test('an old page is told the build and closed, on a client-log and on the auth timeout', async (t) => {
  const port = await withServer(t);
  const url = `ws://127.0.0.1:${port}/ws?session=auth-check&cols=80&rows=24`;
  const origin = { Origin: `http://127.0.0.1:${port}` };
  const build = pageFingerprint();
  const notice = { t: 'idle', build, session: 'auth-check' };

  const noticed = (send) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin });
    const timer = setTimeout(() => reject(new Error('no build notice')), 8000);
    let notice = null;
    ws.once('error', reject);
    ws.once('open', () => send(ws));
    ws.on('message', (raw) => {
      notice = JSON.parse(raw);
    });
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve({ notice, code });
    });
  });

  const fromLog = await noticed((ws) => ws.send(JSON.stringify({ t: 'client-log', kind: 'page-reconnected' })));
  assert.deepEqual(fromLog.notice, notice);
  assert.equal(fromLog.code, 1008);

  const fromTimeout = await noticed(() => {});
  assert.deepEqual(fromTimeout.notice, notice);
  assert.equal(fromTimeout.code, 1008);
});

test('forget-saved refuses a request that does not carry the secret', async (t) => {
  const port = await withServer(t);
  const denied = await request(port, {
    method: 'POST',
    path: '/dtmux/forget-saved?id=abc',
    headers: { 'x-dtmux-cli': '1' },
  });
  assert.equal(denied.status, 403);

  const missing = await request(port, {
    method: 'POST',
    path: '/dtmux/forget-saved?id=abc',
    headers: { 'x-dtmux-cli': '1', 'x-dtmux-secret': pageSecret() },
  });
  assert.equal(missing.status, 404);
});

test('dtmux open and dtmux allow refuse a code on the command line', () => {
  for (const cmd of ['open', 'allow']) {
    const run = spawnSync(process.execPath, [path.join(root, '..', 'bin', 'dtmux.js'), cmd, 'ABCD'], { encoding: 'utf8' });
    assert.equal(run.status, 2, cmd);
    assert.match(run.stderr, /command line/);
  }
});

test('a corrupt page secret is replaced when the server starts', async (t) => {
  fs.mkdirSync(process.env.DTMUX_STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretFile(), 'nope\n', { mode: 0o600 });
  const port = await withServer(t);
  assert.match(pageSecret(), /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(secretFile()).mode & 0o777, 0o600);
  assert.equal(typeof port, 'number');
});

test('a first frame above the WebSocket bound closes the socket and attaches nothing', async (t) => {
  const port = await withServer(t);
  const url = `ws://127.0.0.1:${port}/ws?mode=shell&cols=80&rows=24`;
  const origin = { Origin: `http://127.0.0.1:${port}` };
  const closed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin });
    const frames = [];
    const timer = setTimeout(() => reject(new Error('oversized frame stayed open')), 8000);
    ws.on('message', (raw) => frames.push(String(raw)));
    ws.once('open', () => ws.send(Buffer.alloc(32 * 1024 * 1024 + 1)));
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, frames });
    });
    ws.once('error', () => {});
  });
  assert.deepEqual(closed.frames, []);
  assert.equal(typeof closed.code, 'number');
});

test('a full queue of sockets waiting for auth drops the oldest and lets the new one in', async (t) => {
  const port = await withServer(t);
  const url = `ws://127.0.0.1:${port}/ws?mode=shell&cols=80&rows=24`;
  const origin = { Origin: `http://127.0.0.1:${port}` };
  const opened = (ws) => new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const idle = [];
  for (let i = 0; i < 32; i++) {
    const ws = new WebSocket(url, { headers: origin });
    idle.push(ws);
    await opened(ws);
  }
  const started = Date.now();
  const oldestClosed = new Promise((resolve) => idle[0].once('close', (code, reason) => resolve({ code, reason: String(reason) })));
  const newest = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin });
    const timer = setTimeout(() => reject(new Error('no auth-ok')), 5000);
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', secret: pageSecret() })));
    ws.on('message', (raw) => {
      if (JSON.parse(raw).t === 'auth-ok') {
        clearTimeout(timer);
        ws.close();
        resolve(true);
      }
    });
  });
  assert.equal(newest, true);
  const closed = await oldestClosed;
  assert.equal(closed.code, 1008);
  assert.equal(closed.reason, 'replaced');
  assert.ok(Date.now() - started < 4000, 'the oldest socket was replaced, not timed out');
  for (const ws of idle) ws.close();
});
