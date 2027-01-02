// The HTTPS page: a made-up name, a certificate made here, ports of its own.
// The live tmux socket and the person's home are not used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';

const NAME = 'dtmux.example';
const repo = path.resolve(import.meta.dirname, '..');
const tmuxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-https-tmux-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-https-home-'));
const socket = `dtmux-test-https-${process.pid}`;
Object.assign(process.env, {
  HOME: home,
  SHELL: '/bin/sh',
  ENV: '',
  TMUX_TMPDIR: tmuxRoot,
  DTMUX_TMUX_SOCKET: socket,
  DTMUX_TMUX_BIN: 'tmux',
});
await import('./temp-state.js');

const { startServer, isHttpsRequest } = await import('../server/app.js');
const { openExternal } = await import('../server/open-external.js');
const { readCertPair, watchCert, lastingHttps, keepHttps } = await import('../server/tls-cert.js');
const { clientLogLine } = await import('../server/tmux-session.js');
const { codeFromS, writeCodeFile, codeFile } = await import('../server/page-auth.js');
const { pageSecret } = await import('./ws-auth.js');

const killTmux = (name = socket) => spawnSync('tmux', ['-L', name, 'kill-server'], { stdio: 'ignore' });
test.after(() => {
  killTmux();
  fs.rmSync(tmuxRoot, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

// A self-signed pair for `name`, as a browser wants it: the name is a DNS
// entry of the certificate, not only its subject.
function makeCert(dir, name = NAME, days = 30, stem = 'pair') {
  const cert = path.join(dir, `${stem}-cert.pem`);
  const key = path.join(dir, `${stem}-key.pem`);
  const conf = path.join(dir, `${stem}.cnf`);
  fs.writeFileSync(conf, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${name}\n[ext]\nsubjectAltName=DNS:${name}\n`);
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', String(days), '-nodes', '-config', conf], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  fs.chmodSync(key, 0o600);
  return { cert, key };
}

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(home, 'case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function request(port, { secure = false, method = 'GET', path: reqPath = '/', headers = {}, body, ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({ host: '127.0.0.1', port, path: reqPath, method, headers, ca, servername: secure ? NAME : undefined, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitFor(what, fn, ms = 10_000) {
  for (const end = Date.now() + ms; ; ) {
    const got = await fn();
    if (got) return got;
    assert.ok(Date.now() < end, `waited for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function withHttps(t, { httpsPort, retryMs } = {}) {
  const dir = tempDir(t);
  const files = makeCert(dir);
  const lines = [];
  const conf = { host: NAME, port: httpsPort ?? (await freePort()), ...files };
  const { server, wss, https: secured } = await startServer({ port: 0, https: conf, retryMs, log: (line) => lines.push(line) });
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    killTmux();
  });
  const port = server.address().port;
  const health = async () => JSON.parse((await request(port, { path: '/dtmux/health', headers: { Host: `127.0.0.1:${port}` } })).body).https;
  return { server, port, tls: conf.port, files, dir, lines, secured, health, ca: fs.readFileSync(files.cert) };
}

test('a certificate pair is read, and each thing wrong with one has a reason without a path or a name', (t) => {
  const dir = tempDir(t);
  const good = makeCert(dir);
  const other = makeCert(dir, 'other.example', 30, 'other');
  const pair = readCertPair(good.cert, good.key, NAME);
  assert.ok(pair.notBefore < pair.notAfter);

  const reason = (cert, key, name = NAME) => {
    try {
      readCertPair(cert, key, name);
    } catch (err) {
      assert.ok(!err.message.includes(dir) && !err.message.includes(name), err.message);
      return err.message;
    }
    return null;
  };
  assert.equal(reason(path.join(dir, 'none.pem'), good.key), 'the certificate file is missing');
  assert.equal(reason(good.cert, path.join(dir, 'none.pem')), 'the key file is missing');
  assert.equal(reason(good.cert, other.key), 'the certificate and the key do not match');
  assert.equal(reason(other.cert, other.key), 'the certificate does not cover the configured name');
  assert.equal(reason(good.key, good.key), 'the certificate file holds no certificate');
  fs.chmodSync(good.key, 0o640);
  assert.equal(reason(good.cert, good.key), 'the key file is readable by group or others');
});

test('a key made private again is taken although nothing else about the file changed', (t) => {
  const dir = tempDir(t);
  const files = makeCert(dir);
  fs.chmodSync(files.key, 0o644);
  const installed = [];
  const lines = [];
  const watch = watchCert({ ...files, host: NAME, install: (pair) => installed.push(pair), log: (line) => lines.push(line), everyMs: 3_600_000 });
  t.after(() => watch.stop());
  assert.equal(watch.usable(), false);
  assert.deepEqual(lines, ['off: the key file is readable by group or others']);
  watch.look();
  watch.look();
  assert.equal(lines.length, 1, 'the same trouble is said once');
  fs.chmodSync(files.key, 0o600);
  watch.look();
  assert.equal(installed.length, 1);
  assert.equal(watch.usable(), true);
  assert.deepEqual(lines.slice(1), ['the certificate is in use']);
});

test('a renewed pair takes over, and one that is bad, early or ended does not displace a working one', (t) => {
  const dir = tempDir(t);
  const files = makeCert(dir);
  const installed = [];
  const lines = [];
  let now = Date.now();
  // openssl here cannot date a certificate ahead, so one pair is read as if
  // its first moment were an hour away.
  let early = null;
  let ended = null;
  const read = (...args) => {
    const pair = readCertPair(...args);
    if (early && pair.cert.equals(early)) pair.notBefore = new Date(Date.now() + 3_600_000);
    if (ended && pair.cert.equals(ended)) pair.notAfter = new Date(Date.now() - 3_600_000);
    return pair;
  };
  const watch = watchCert({ ...files, host: NAME, install: (pair) => installed.push(pair), log: (line) => lines.push(line), everyMs: 3_600_000, now: () => now, read });
  t.after(() => watch.stop());
  assert.equal(installed.length, 1);
  assert.deepEqual(lines, []);
  const replace = (from) => {
    fs.copyFileSync(from.key, `${files.key}.new`);
    fs.renameSync(`${files.key}.new`, files.key);
    fs.copyFileSync(from.cert, `${files.cert}.new`);
    fs.renameSync(`${files.cert}.new`, files.cert);
  };

  // A renewal, put in place by rename.
  const renewed = makeCert(dir, NAME, 60, 'renewed');
  replace(renewed);
  watch.look();
  assert.equal(installed.length, 2);
  assert.ok(installed[1].cert.equals(fs.readFileSync(renewed.cert)));

  // A pair for another name: refused, the renewed one stays in use.
  replace(makeCert(dir, 'other.example', 30, 'other'));
  watch.look();
  assert.equal(installed.length, 2);
  assert.equal(watch.usable(), true);
  assert.equal(watch.state.problem, 'the certificate does not cover the configured name');

  // A pair whose first day is still ahead: the one in use stays until then.
  const later = makeCert(dir, NAME, 90, 'later');
  early = fs.readFileSync(later.cert);
  replace(later);
  watch.look();
  assert.equal(installed.length, 2);
  assert.equal(watch.usable(), true);
  assert.equal(watch.state.problem, 'the new certificate is not valid yet, the one in use stays');
  now = Date.now() + 2 * 3_600_000;
  watch.look();
  assert.equal(installed.length, 3, 'taken at its first moment, with no change of the files');
  assert.equal(watch.state.problem, null);

  // A pair that has already ended: the one in use stays.
  const stale = makeCert(dir, NAME, 30, 'stale');
  ended = fs.readFileSync(stale.cert);
  replace(stale);
  watch.look();
  assert.equal(installed.length, 3);
  assert.equal(watch.usable(), true);
  assert.equal(watch.state.problem, 'the new certificate has ended, the one in use stays');
  replace(later);
  watch.look();
  assert.equal(watch.state.problem, null);
  assert.equal(installed.length, 3, 'the same pair again is not put in use twice');

  // The pair in use runs out: said once as a warning, then as ended.
  now = Date.now() + 80 * 24 * 3_600_000; // the pair lasts 90 days
  watch.look();
  assert.match(watch.warning(), /^the certificate ends \d{4}-\d\d-\d\d$/);
  now = Date.now() + 100 * 24 * 3_600_000;
  watch.look();
  assert.equal(watch.usable(), false);
  assert.match(watch.warning(), /^the certificate ended /);
  for (const line of lines) assert.ok(!line.includes(dir) && !line.includes(NAME), line);
});

test('the https settings of the last good start are used when the config file has a mistake', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'https.json');
  const write = (to, text) => fs.writeFileSync(to, text, { mode: 0o600 });
  const conf = { host: NAME, port: 7000, cert: '/made/up/cert.pem', key: '/made/up/key.pem' };
  const broken = () => {
    throw new Error(`a mistake that names ${NAME}`);
  };
  assert.deepEqual(lastingHttps({ load: broken, file }), { conf: null, fromConfig: false }, 'nothing was kept yet');
  assert.deepEqual(lastingHttps({ load: () => conf, file }), { conf, fromConfig: true });
  assert.equal(fs.existsSync(file), false, 'reading the settings keeps nothing: a start that fails must not');
  keepHttps({ conf, file, write });
  const lines = [];
  assert.deepEqual(lastingHttps({ load: broken, file, log: (line) => lines.push(line) }), { conf, fromConfig: false });
  assert.deepEqual(lines, ['HTTPS: the config file has a mistake, the settings of the last start are used']);
  keepHttps({ conf: null, file, write });
  assert.equal(fs.existsSync(file), false, 'taking the block out takes the kept settings away');
  assert.deepEqual(lastingHttps({ load: broken, file }), { conf: null, fromConfig: false });
});

test('on port 443 the name is accepted as a browser sends it, without the port', () => {
  const req = (host, origin) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host, ...(origin === undefined ? {} : { origin }) } });
  const on443 = (host, origin, opts) => isHttpsRequest(req(host, origin), { host: NAME, port: 443, ...opts });
  assert.equal(on443(NAME), true);
  assert.equal(on443(`${NAME}:443`), true);
  assert.equal(on443(NAME, `https://${NAME}`, { requireOrigin: true }), true);
  assert.equal(on443(NAME, undefined, { requireOrigin: true }), false);
  assert.equal(on443(NAME, `http://${NAME}`, { requireOrigin: true }), false);
  assert.equal(on443(NAME, `https://${NAME}.other.example`, { requireOrigin: true }), false);
  assert.equal(on443(`${NAME}:444`), false);
  const on7000 = (host, origin, opts) => isHttpsRequest(req(host, origin), { host: NAME, port: 7000, ...opts });
  assert.equal(on7000(NAME), false, 'another port must be named');
  assert.equal(on7000(`${NAME}:7000`, `https://${NAME}:7000`, { requireOrigin: true }), true);
  assert.equal(on7000(`${NAME}:7000`, `https://${NAME}`, { requireOrigin: true }), false);
  assert.equal(isHttpsRequest({ socket: { remoteAddress: '10.0.0.5' }, headers: { host: NAME } }, { host: NAME, port: 443 }), false);
});

test('a link that is opened leaves no address in the log, also when the opener fails', async (t) => {
  const dir = tempDir(t);
  for (const name of ['open', 'xdg-open']) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "cannot open $1 on host ${NAME} with /made/up/profile" >&2\nexit 3\n`, { mode: 0o755 });
  const said = [];
  const real = { log: console.log, error: console.error, path: process.env.PATH };
  console.log = (line) => said.push(String(line));
  console.error = (line) => said.push(String(line));
  process.env.PATH = `${dir}:${real.path}`;
  t.after(() => Object.assign(console, { log: real.log, error: real.error }));
  try {
    openExternal(`https://${NAME}:7000/some/page?q=1`);
  } finally {
    process.env.PATH = real.path;
  }
  await waitFor('the opener has failed', () => said.some((line) => line.startsWith('open exited 3')));
  Object.assign(console, { log: real.log, error: real.error });
  assert.deepEqual(said, ['open a https link', 'open exited 3']);
});

test('the address of the page stays out of the log line of a page error', () => {
  const line = clientLogLine('main', { kind: 'window-error', message: `TypeError at https://${NAME}:7000/app.js:10:5`, details: { source: `wss://${NAME}:7000/ws` } });
  assert.ok(line.includes('TypeError at /app.js:10:5'), line);
  assert.ok(!line.includes(NAME), line);
});

test('the name is served on the HTTPS port alone, and the plain port answers as before', async (t) => {
  const { port, tls, ca, health, lines } = await withHttps(t);
  await waitFor('HTTPS is up', async () => (await health()).serving);
  assert.deepEqual(await health(), { host: NAME, port: tls, serving: true, problem: null, warning: null });

  // A bookmark: a plain navigation sends no Origin.
  const page = await request(tls, { secure: true, ca, headers: { Host: `${NAME}:${tls}` } });
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>dtmux/);
  assert.equal((await request(tls, { secure: true, ca, path: '/app.js', headers: { Host: `${NAME}:${tls}` } })).status, 200);

  // Another name, the loopback address, or the plain port's number: refused.
  for (const host of [`127.0.0.1:${tls}`, `other.example:${tls}`, `${NAME}:${port}`, NAME]) {
    assert.equal((await request(tls, { secure: true, ca, headers: { Host: host } })).status, 403, host);
  }
  // The name on the plain port: refused. The plain page itself: unchanged.
  assert.equal((await request(port, { headers: { Host: `${NAME}:${port}` } })).status, 403);
  assert.equal((await request(port, { headers: { Host: `${NAME}:${tls}` } })).status, 403);
  assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
  const moved = await request(port, { headers: { Host: `localhost:${port}` } });
  assert.equal(moved.status, 302);

  // The sign-in route wants the page's own address as Origin, and then gives the secret.
  const S = randomBytes(32);
  writeCodeFile(codeFile(), codeFromS(S));
  const claim = (origin) => request(tls, { secure: true, ca, method: 'POST', path: '/dtmux/claim', headers: { Host: `${NAME}:${tls}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ s: S.toString('base64') }) });
  assert.equal((await claim(`http://${NAME}:${tls}`)).status, 403);
  assert.equal((await claim(`https://${NAME}:${port}`)).status, 403);
  assert.equal((await claim(`http://127.0.0.1:${port}`)).status, 403);
  const given = await claim(`https://${NAME}:${tls}`);
  assert.equal(given.status, 200);
  assert.equal(JSON.parse(given.body).secret, pageSecret());
  for (const line of lines) assert.ok(!line.includes(NAME), line);
});

test('a shell runs over the HTTPS address after the sign-in, and not before', { timeout: 30_000 }, async (t) => {
  const { tls, ca } = await withHttps(t);
  const open = (origin) => new WebSocket(`wss://127.0.0.1:${tls}/ws?mode=shell&cols=80&rows=24`, { ca, servername: NAME, headers: { Host: `${NAME}:${tls}` }, origin });
  const closed = (ws) => new Promise((resolve) => ws.once('close', (code) => resolve(code)).once('error', () => {}));

  assert.equal(await closed(open(`http://127.0.0.1:${tls}`)), 1008, 'another origin');
  const unsigned = open(`https://${NAME}:${tls}`);
  const early = [];
  unsigned.on('message', (data) => early.push(String(data)));
  unsigned.once('open', () => unsigned.send(JSON.stringify({ t: 'auth', secret: '0'.repeat(64) })));
  assert.equal(await closed(unsigned), 4003, 'a wrong secret');
  assert.deepEqual(early, [], 'and it is sent nothing');

  const ws = open(`https://${NAME}:${tls}`);
  t.after(() => ws.terminate());
  const seen = await new Promise((resolve, reject) => {
    let authed = false;
    let text = '';
    ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', secret: pageSecret() })));
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg.t === 'auth-ok') {
        authed = true;
        ws.send(JSON.stringify({ t: 'in', d: 'echo over-$((40+2))-tls\n' }));
        return;
      }
      assert.ok(authed, 'nothing before the sign-in');
      if (msg.t !== 'out') return;
      text += msg.d;
      if (text.includes('over-42-tls')) resolve(text);
    });
    ws.once('close', () => reject(new Error('closed before the shell result')));
    ws.once('error', reject);
  });
  assert.match(seen, /over-42-tls/);
});

test('a taken HTTPS port leaves the plain page working, and HTTPS comes up once the port is free', async (t) => {
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => blocker.once('listening', resolve));
  t.after(() => blocker.close());
  const tls = blocker.address().port;
  const { port, health, lines, ca } = await withHttps(t, { httpsPort: tls, retryMs: 100 });
  await waitFor('the trouble is known', async () => (await health()).problem);
  assert.deepEqual(await health(), { host: NAME, port: tls, serving: false, problem: 'the HTTPS port is taken', warning: null });
  assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 600)); // several more tries
  assert.deepEqual(lines, ['HTTPS: the HTTPS port is taken'], 'said once, however often it is tried');
  await new Promise((resolve) => blocker.close(resolve));
  await waitFor('HTTPS is up', async () => (await health()).serving);
  assert.equal((await request(tls, { secure: true, ca, headers: { Host: `${NAME}:${tls}` } })).status, 200);
  assert.deepEqual(lines, ['HTTPS: the HTTPS port is taken', 'HTTPS: listening']);
});

test('closing the server frees the HTTPS port at once, with a connection on it that never spoke', async (t) => {
  const { server, tls, health } = await withHttps(t);
  await waitFor('HTTPS is up', async () => (await health()).serving);
  const idle = net.connect(tls, '127.0.0.1');
  await new Promise((resolve, reject) => idle.once('connect', resolve).once('error', reject));
  idle.on('error', () => {});
  const gone = new Promise((resolve) => idle.once('close', resolve));
  const started = Date.now();
  await Promise.all([new Promise((resolve) => server.close(resolve)), gone]);
  assert.ok(Date.now() - started < 3000, 'no wait for a handshake that never comes');
  const again = net.createServer().listen(tls, '127.0.0.1');
  await new Promise((resolve, reject) => again.once('listening', resolve).once('error', reject));
  await new Promise((resolve) => again.close(resolve));
});

test('dtmux status and dtmux open use the HTTPS address while it works, and the plain one when it does not', { timeout: 60_000 }, async (t) => {
  const dir = tempDir(t);
  const files = makeCert(dir);
  const state = path.join(dir, 'state');
  const configFile = path.join(dir, 'dtmux.yaml');
  const port = await freePort();
  const tls = await freePort();
  fs.writeFileSync(configFile, `port: ${port}\nhttps:\n  host: ${NAME}\n  port: ${tls}\n  cert: ${files.cert}\n  key: ${files.key}\n`);
  // What `dtmux open` would hand to the browser is written down here instead.
  const bin = path.join(dir, 'bin');
  const opened = path.join(dir, 'opened');
  fs.mkdirSync(bin);
  for (const name of ['open', 'xdg-open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "$1" >> "${opened}"\n`, { mode: 0o755 });
  const tmuxName = `${socket}-cli`;
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, TMUX_TMPDIR: tmuxRoot, SHELL: '/bin/sh', TERM: 'xterm-256color', DTMUX_STATE_DIR: state, DTMUX_CONFIG: configFile, DTMUX_TMUX_SOCKET: tmuxName, DTMUX_TMUX_BIN: 'tmux', DTMUX_FROM_SOURCE: '1', DTMUX_SUMMARY_MODEL: 'off' };
  const logFile = path.join(dir, 'daemon.log');
  const out = fs.openSync(logFile, 'a');
  const daemon = spawn(process.execPath, ['server/daemon.js', String(port)], { cwd: repo, env, stdio: ['ignore', out, out] });
  t.after(() => {
    daemon.kill('SIGKILL');
    killTmux(tmuxName);
  });
  const run = (...args) => spawnSync(process.execPath, ['bin/dtmux.js', ...args], { cwd: repo, env, encoding: 'utf8', input: '\n' });
  await waitFor('the daemon serves HTTPS', () => /HTTPS page: /.test(run('status').stdout), 20_000);

  const status = run('status');
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes(`dtmux is running: http://127.0.0.1:${port}/`), status.stdout);
  assert.ok(status.stdout.includes(`HTTPS page: https://${NAME}:${tls}/`), status.stdout);
  assert.equal(run('open').status, 0);
  await waitFor('the page was opened', () => fs.existsSync(opened));
  assert.equal(fs.readFileSync(opened, 'utf8').trim(), `https://${NAME}:${tls}/`);

  // The key becomes readable by others. The pair in use stays, and status says what is wrong.
  fs.chmodSync(files.key, 0o644);
  await waitFor('the trouble is said', () => /HTTPS: the key file is readable by group or others/.test(run('status').stdout));
  assert.ok(run('status').stdout.includes(`HTTPS page: https://${NAME}:${tls}/`));

  // The config file gets a mistake on another line. Status still asks the daemon.
  fs.appendFileSync(configFile, 'noSuchKey: 1\n');
  assert.ok(run('status').stdout.includes(`HTTPS page: https://${NAME}:${tls}/`));

  // A new daemon on that folder: the config file still has its mistake, so
  // the settings of the last good start are used, and the key is still
  // readable by others, so there is no HTTPS. `dtmux open` says so and opens
  // the plain page.
  daemon.kill('SIGTERM');
  await new Promise((resolve) => daemon.once('exit', resolve));
  fs.unlinkSync(opened);
  const second = spawn(process.execPath, ['server/daemon.js', String(port)], { cwd: repo, env, stdio: ['ignore', out, out] });
  t.after(() => second.kill('SIGKILL'));
  await waitFor('the second daemon says why HTTPS is off', () => /HTTPS page is off: the key file is readable by group or others/.test(run('status').stdout), 20_000);
  const plain = run('open');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /HTTPS page is off \(the key file is readable by group or others\), opening the plain page\./);
  await waitFor('the page was opened', () => fs.existsSync(opened));
  assert.equal(fs.readFileSync(opened, 'utf8').trim(), `http://127.0.0.1:${port}/`);

  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /HTTPS: the config file has a mistake, the settings of the last start are used/);
  assert.match(log, /HTTPS: listening/);
  assert.ok(!log.includes(NAME) && !log.includes(dir), 'neither the name nor a path is in the log');
});
