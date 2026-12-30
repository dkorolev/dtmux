// What a sandbox can be given: repositories and logins.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { repoFolder, parseSource, withoutLogin, cloneProblem } from '../server/repos.js';
import { signinsFor, readToken, WRITE_SIGNINS } from '../server/signins.js';
import { runForm, newForm, press } from '../server/dialog.js';

const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-extras-')));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function makeRepo(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'here\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'secret\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'first');
  git(dir, 'branch', 'feature/x');
  return dir;
}
const never = () => assert.fail('it asked');

test('what is typed: folders, addresses, and what is neither', () => {
  const h = '/home/me';
  for (const [text, dir] of [['~/a', '/home/me/a'], ['/x/y/', '/x/y/'], ["'/x/a b'", '/x/a b'], ['/x/a\\ b', '/x/a b'], ['file:///x/a%20b', '/x/a b'], ['~', '/home/me']]) assert.equal(parseSource(text, h).dir, path.normalize(dir));
  for (const url of ['https://github.com/a/b', 'http://h/a.git', 'ssh://git@h:22/a', 'git@github.com:a/b.git', 'git://h/a']) assert.equal(parseSource(`git clone ${url}`, h).url, url);
  for (const text of ['', 'a/b', 'ext::sh -c id', 'https://-oProxyCommand=x', '-u@h:x', 'git@h:-x', 'ftp://h/a', '--upload-pack=x']) assert.throws(() => parseSource(text, h), Error, text);
  assert.equal(withoutLogin('https://me:secret@h/a.git'), 'https://h/a.git');
  assert.equal(withoutLogin('git@h:a.git'), 'git@h:a.git');
});

test('a clean folder is taken without a question, with its branches and no more', async () => {
  const root = temp();
  const dir = makeRepo(root, 'one');
  git(dir, 'remote', 'add', 'origin', 'https://me:secret@example.com/one.git');
  fs.writeFileSync(path.join(dir, 'secret'), 'ignored by git, and not a reason to ask\n');
  const lost = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: 'never committed\n', encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(dir, 'sub'));
  const repos = repoFolder();
  const item = await repos.add(path.join(dir, 'sub'), { ask: never }); // from inside of it
  const to = path.join(repos.dir, 'one');
  assert.match(item.label, /^one \(\d+ KB\)$/);
  assert.equal(git(to, 'branch', '--format=%(refname:short)'), 'feature/x\nmain');
  assert.equal(git(to, 'remote', 'get-url', 'origin'), 'https://example.com/one.git');
  assert.equal(git(to, 'status', '--porcelain'), '');
  assert.ok(!fs.existsSync(path.join(to, 'secret')));
  assert.notEqual(spawnSync('git', ['-C', to, 'cat-file', '-e', lost]).status, 0);
  assert.ok(!fs.readFileSync(path.join(to, '.git/config'), 'utf8').includes(root));
  await assert.rejects(repos.add(dir, { ask: never }), /in the list already/);
  repos.remove(item);
  assert.ok(!fs.existsSync(to));
  repos.drop();
  assert.ok(!fs.existsSync(repos.dir));
  fs.rmSync(root, { recursive: true });
});

test('a folder that is not clean is asked about: as it is, committed only, or not', async () => {
  const root = temp();
  const dir = makeRepo(root, 'two');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  fs.mkdirSync(path.join(dir, 'new dir'));
  fs.writeFileSync(path.join(dir, 'new dir/é.sh'), 'x\n', { mode: 0o755 });
  fs.symlinkSync('/nowhere', path.join(dir, 'link'));
  const asked = [];
  const ask = (key) => async (text) => (asked.push(text), key);
  const repos = repoFolder();
  for (const no of ['n', null]) assert.equal(await repos.add(dir, { ask: ask(no) }), null);
  assert.deepEqual(repos.items, []);
  assert.match(asked[0], /two is not clean: 2 changed files, 2 new files/);
  let item = await repos.add(dir, { ask: ask('c') });
  const to = path.join(repos.dir, 'two');
  assert.equal(git(to, 'status', '--porcelain'), '');
  assert.equal(git(to, 'remote'), '');
  assert.match(item.label, /only what is committed/);
  repos.remove(item);
  item = await repos.add(dir, { ask: ask('y') });
  assert.match(item.label, /with 4 not committed/);
  assert.equal(git(to, 'status', '--porcelain', '-uall'), git(dir, 'status', '--porcelain', '-uall'));
  assert.equal(fs.statSync(path.join(to, 'new dir/é.sh')).mode & 0o777, 0o755);
  assert.equal(fs.readlinkSync(path.join(to, 'link')), '/nowhere');
  repos.drop();
  fs.rmSync(root, { recursive: true });
});

test('folders that cannot be taken say why', async () => {
  const root = temp();
  const repos = repoFolder();
  const why = (name, re) => assert.rejects(repos.add(path.join(root, name), { ask: never }), re);
  fs.mkdirSync(path.join(root, 'plain'));
  fs.writeFileSync(path.join(root, 'file'), '');
  fs.mkdirSync(path.join(root, 'empty'));
  git(path.join(root, 'empty'), 'init', '-q');
  fs.mkdirSync(path.join(root, 'locked'), { mode: 0 });
  await why('nothing', /does not exist/);
  await why('plain', /is not a git repository/);
  await why('file', /is a file/);
  await why('empty', /has no commits yet/);
  if (process.getuid() !== 0) await why('locked', /Permission denied/);
  assert.deepEqual(fs.readdirSync(repos.dir), []);
  repos.drop();
  fs.chmodSync(path.join(root, 'locked'), 0o700);
  fs.rmSync(root, { recursive: true });
});

test('an http address: taken, asked for a login, not there; and stopped', async () => {
  const root = temp();
  const dir = makeRepo(root, 'web');
  git(root, 'clone', '-q', '--bare', dir, 'web.git');
  git(path.join(root, 'web.git'), 'update-server-info');
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://h');
    if (pathname.startsWith('/slow')) return; // never answers
    if (pathname.startsWith('/private')) return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end();
    const file = path.join(root, pathname);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = `127.0.0.1:${server.address().port}`;
  const repos = repoFolder();
  const item = await repos.add(`http://me:secret@${at}/web.git`, { ask: never });
  assert.equal(item.name, 'web');
  assert.ok(!fs.readFileSync(path.join(repos.dir, 'web/.git/config'), 'utf8').includes('secret'));
  await assert.rejects(repos.add(`http://${at}/nope.git`, { ask: never }), /does not exist, or this computer has no access/);
  await assert.rejects(repos.add(`http://me:secret@${at}/private.git`, { ask: never }), (e) => /^Permission denied/.test(e.message) && !e.message.includes('secret'));
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  await assert.rejects(repos.add(`http://${at}/slow.git`, { ask: never, signal: abort.signal }), /Stopped/);
  assert.deepEqual(fs.readdirSync(repos.dir), ['web']);
  repos.drop();
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true });
});

test('what ssh says is put in words', () => {
  const url = 'git@github.com:a/b.git';
  assert.match(cloneProblem(url, 'ERROR: Repository not found.\nfatal: Could not read from remote repository.'), /does not exist, or this computer has no access/);
  assert.match(cloneProblem(url, 'git@github.com: Permission denied (publickey).\nfatal: x'), /^Permission denied: github.com/);
  assert.match(cloneProblem(url, 'Host key verification failed.'), /does not know the server github.com/);
  assert.match(cloneProblem('https://no.example/x', "fatal: unable to access: Could not resolve host: no.example"), /no server no.example/);
});

const jwt = (end) => `x.${Buffer.from(JSON.stringify({ exp: end / 1000 })).toString('base64url')}.x`;
test('logins: what can be renewed only here is not sent', async () => {
  const home = temp();
  const now = Date.now();
  const ends = now + 50 * 60000;
  const put = (name, v) => (fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true }), fs.writeFileSync(path.join(home, name), typeof v === 'string' ? v : JSON.stringify(v)));
  const get = (names, remote = {}, renew = () => assert.fail('renewed')) => signinsFor(names, remote, ends, { home, now, renew });
  await assert.rejects(get(['claude']), /setup-token/);
  await assert.rejects(get(['codex']), /not signed in/);
  await assert.rejects(get(['grok']), /not signed in/);
  put('.env', 'export OTHER=1\nexport TOK="sk-ant-oat01-abc"\n');
  assert.equal(readToken('~/.env:TOK', home), 'sk-ant-oat01-abc');
  await assert.rejects(get(['claude'], { claudeToken: '~/.env:NO' }), /there is no NO/);
  await assert.rejects(get(['claude'], { claudeToken: '~/.env:OTHER' }), /not a token/);
  put('.codex/auth.json', { auth_mode: 'chatgpt', tokens: { access_token: jwt(now + 1e8), refresh_token: 'KEEP' } });
  const xai = (end) => ({ 'https://auth.x.ai::1': { key: 'OTHER', refresh_token: 'KEEP' }, 'cursor::session': { key: 'k', refresh_token: 'KEEP', expires_at: new Date(end).toISOString() } });
  put('.grok/auth.json', xai(now - 1));
  const all = await get(['claude', 'codex', 'grok'], { claudeToken: '~/.env:TOK' }, async () => put('.grok/auth.json', xai(now + 20 * 60000)));
  assert.ok(!JSON.stringify(all).includes('KEEP') && !JSON.stringify(all).includes('OTHER'));
  assert.deepEqual(all.env, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abc' });
  assert.match(all.until.join(), /Grok Build is signed in for 20 minutes only/);
  put('.codex/auth.json', { tokens: { access_token: jwt(now + 60000), refresh_token: 'KEEP' } });
  await assert.rejects(get(['codex']), /runs out before the sandbox does/);
  // And they are written there for their owner alone.
  const there = temp();
  const r = spawnSync('bash', ['-c', WRITE_SIGNINS], { input: JSON.stringify(all), env: { ...process.env, HOME: there }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(path.join(there, '.codex/auth.json')).mode & 0o777, 0o600);
  assert.equal(execFileSync('bash', ['-c', '. ~/.bashrc; echo $CLAUDE_CODE_OAUTH_TOKEN'], { env: { HOME: there, PATH: process.env.PATH }, encoding: 'utf8' }).trim(), 'sk-ant-oat01-abc');
  for (const d of [home, there]) fs.rmSync(d, { recursive: true });
});

test('the form: several pasted at once, a question, Esc, and Create with one still typed', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let screen = '';
  const output = { write: (s) => (screen = s) };
  const items = [];
  const list = {
    items,
    remove: (x) => items.splice(items.indexOf(x), 1),
    async add(text, { ask, signal }) {
      if (text === 'dirty' && (await ask('Is that so? y n', ['y', 'n'])) !== 'y') return null;
      if (text === 'bad') throw new Error('That is bad.');
      if (text === 'slow') await new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('Stopped.'))));
      items.push({ label: text });
      return items.at(-1);
    },
  };
  const type = async (s) => (input.write(s), await new Promise((r) => setTimeout(r, 30)));
  const got = runForm({ title: 'T', fields: [{ name: 'c', label: 'Check', value: false, check: true }, { name: 'l', label: 'List', value: '', list }] }, async (v) => v, { input, output });
  await type(' \rone\rtwo\r');
  assert.deepEqual(items.map((i) => i.label), ['one', 'two']);
  await type('\x7f'); // the last one goes
  await type('bad\r');
  assert.match(screen, /That is bad/);
  await type('\b');
  await type('dirty\r');
  assert.match(screen, /Is that so/);
  await type('q');
  assert.match(screen, /Is that so/); // no answer
  await type('y');
  await type('slow\r');
  await type('\x1b'); // stops that, not the form
  assert.match(screen, /Stopped/);
  await type('\blast\t\r');
  assert.deepEqual(await got, { c: true, l: [{ label: 'one' }, { label: 'dirty' }, { label: 'last' }] });
});

test('a held Backspace empties the field and stops there; a press of its own takes one out', () => {
  const items = ['one', 'two', 'three'];
  const form = newForm({ title: 'T', fields: [{ name: 'l', label: 'L', value: 'abc', list: { items, remove: (x) => items.splice(items.indexOf(x), 1) } }] });
  let t = 1e6;
  for (let i = 0; i < 40; i++) press(form, { key: 'erase' }, (t += 40));
  assert.equal(form.fields[0].value, '');
  assert.equal(items.length, 3);
  press(form, { key: 'erase' }, (t += 1000));
  press(form, { key: 'erase' }, (t += 40));
  assert.deepEqual(items, ['one', 'two']);
});

test('a folder from anybody runs nothing here, and writes nowhere else', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-anybody-'));
  const [dir, away, ran] = ['repo', 'away', 'ran'].map((n) => path.join(root, n));
  fs.mkdirSync(dir);
  fs.mkdirSync(away);
  fs.writeFileSync(path.join(away, 'file'), 'mine');
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=own\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.symlinkSync(away, path.join(dir, 'link'));
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
  // Its own settings name programs; and a link of the commit is a folder now.
  const program = path.join(root, 'program');
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> '${ran}'\ncat\n`, { mode: 0o755 });
  git(dir, 'config', 'core.fsmonitor', program);
  git(dir, 'config', 'filter.own.clean', program);
  fs.writeFileSync(path.join(dir, '.git/info/exclude'), 'hidden\n');
  fs.writeFileSync(path.join(dir, 'hidden'), 'ignored');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.rmSync(path.join(dir, 'link'));
  fs.mkdirSync(path.join(dir, 'link'));
  fs.writeFileSync(path.join(dir, 'link/file'), 'theirs');
  const repos = repoFolder();
  const item = await repos.add(dir, { ask: async () => 'y' });
  const to = path.join(repos.dir, item.name);
  assert.ok(!fs.existsSync(ran), 'a program of the folder ran');
  assert.equal(fs.readFileSync(path.join(away, 'file'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(path.join(to, 'link/file'), 'utf8'), 'theirs');
  assert.equal(fs.readFileSync(path.join(to, 'a.txt'), 'utf8'), 'two\n');
  assert.ok(!fs.existsSync(path.join(to, 'hidden')));
  repos.drop();
  fs.rmSync(root, { recursive: true });
});

test('of one that could not be added, nothing stays to be sent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-half-'));
  for (const n of ['good', 'bad']) {
    fs.mkdirSync(path.join(root, n));
    git(path.join(root, n), 'init', '-q');
    git(path.join(root, n), '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
  }
  fs.writeFileSync(path.join(root, 'bad/new'), 'x', { mode: 0 }); // cannot be read, so its copy fails
  const repos = repoFolder();
  await repos.add(path.join(root, 'good'), { ask: never });
  await assert.rejects(repos.add(path.join(root, 'bad'), { ask: async () => 'y' }));
  assert.deepEqual(fs.readdirSync(repos.dir), ['good']);
  await assert.rejects(repos.add(path.join(root, 'bad'), { ask: async () => Promise.reject(new Error('stopped')) }));
  assert.deepEqual(fs.readdirSync(repos.dir), ['good']);
  repos.drop();
  fs.rmSync(root, { recursive: true });
});
