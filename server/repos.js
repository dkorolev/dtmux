// Repositories for a sandbox (see sandbox.js). Each is cloned on this computer,
// with this computer's access, into a temporary folder; that copy is sent. The
// sandbox gets no key and no login of ours for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const MOST_MB = 3000; // what a sandbox's disk has room for, with some to work in
const RESERVED = new Set(['work', 'casts', 'snap']); // folders there already
const problem = (text) => new Error(text);

export const tidy = (home, text) => (text === home ? '~' : text.startsWith(`${home}/`) ? `~/${text.slice(home.length + 1)}` : text);

// What was typed -> { url } or { dir }; throws a sentence to show.
export function parseSource(text, home = os.homedir()) {
  let s = String(text).trim().replace(/^git\s+clone\s+/, '').trim();
  const quoted = /^(['"])(.*)\1$/.exec(s);
  s = quoted ? quoted[2] : s.replace(/\\(.)/g, '$1'); // as a terminal or Finder gives a path
  if (/^file:\/\//i.test(s)) s = decodeURIComponent(s.replace(/^file:\/\/(localhost)?/i, ''));
  if (/^(https?|ssh|git):\/\/[^\s/-][^\s]*$/i.test(s)) return { url: s };
  if (/^[a-z0-9_][\w.-]*@[a-z0-9][\w.-]*:[^\s-][^\s]*$/i.test(s)) return { url: s };
  if (/^[a-z][\w+.-]*:\/\//i.test(s)) throw problem(`${s.split(':')[0]}:// is not an address that repositories are taken from. Use https://, ssh:// or git@host:path.`);
  if (s === '~' || s.startsWith('~/')) s = path.join(home, s.slice(1));
  if (!path.isAbsolute(s)) throw problem(`"${s}" is neither a whole path (/… or ~/…) nor an address (https://… or git@host:path).`);
  return { dir: path.normalize(s) };
}

// An address without the name and password that may be in it.
export function withoutLogin(url) {
  if (!/^https?:/i.test(url)) return url;
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return url;
    u.username = '';
    u.password = '';
    return u.href;
  } catch {
    return '';
  }
}

// Runs git where it cannot ask anything: no terminal, no prompt. A session of
// its own, so that its ssh finds no terminal either, and all of it can be ended.
function git(args, { signal, minutes = 1 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        SSH_ASKPASS_REQUIRE: 'never',
        GCM_INTERACTIVE: 'never',
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15',
        GIT_ALLOW_PROTOCOL: 'http:https:ssh:git:file',
        GIT_OPTIONAL_LOCKS: '0',
      },
    });
    const out = [];
    let err = '';
    let why = null;
    const end = (reason) => {
      why ??= reason;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => end(`It took longer than ${minutes} minutes.`), minutes * 60000);
    const stop = () => end('Stopped.');
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-20000)));
    const settle = (fn) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      fn();
    };
    child.on('error', (e) => settle(() => reject(problem(`git could not be run: ${e.message}`))));
    child.on('close', (code) =>
      settle(() => {
        if (why) return reject(problem(why));
        if (code) return reject(Object.assign(problem(err.trim().split('\n').pop() || `git ended with ${code}`), { git: err }));
        resolve(Buffer.concat(out).toString('utf8'));
      }),
    );
  });
}

// Why a clone did not work, in words.
export function cloneProblem(url, err) {
  const shown = withoutLogin(url);
  const host = /^[a-z]+:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(url)?.[1] ?? /@([^:]+):/.exec(url)?.[1] ?? 'the server';
  if (/could not resolve host/i.test(err)) return `There is no server ${host}, or no network.`;
  if (/host key verification failed/i.test(err)) return `This computer does not know the server ${host} yet. Connect to it once with ssh, then try again.`;
  if (/permission denied \(/i.test(err)) return `Permission denied: ${host} does not accept this computer's ssh key.`;
  if (/repository .*not found|not found: |error: 404|does not appear to be a git repository|does not exist/i.test(err)) return `${shown} does not exist, or this computer has no access to it.`;
  if (/could not read (username|password)|authentication failed|terminal prompts disabled|error: 40[13]|access denied|invalid credentials/i.test(err)) return `Permission denied: ${host} wants a login for ${shown}, and this computer has none that works.`;
  if (/connection (refused|timed out)|operation timed out|failed to connect|couldn't connect/i.test(err)) return `${host} does not answer.`;
  return `${shown} could not be cloned: ${err.trim().split('\n').filter((l) => /fatal|error/i.test(l)).pop() ?? 'git failed'}`;
}

// `git status` -z -> [{ path, isNew }].
export function parseStatus(text) {
  return text.split('\0').filter(Boolean).map((l) => ({ path: l.slice(3), isNew: l.startsWith('??') }));
}

export function dirtyText(name, changes) {
  const fresh = changes.filter((c) => c.isNew);
  const count = (n, what) => (n ? [`${n} ${what} file${n === 1 ? '' : 's'}`] : []);
  const some = changes.slice(0, 3).map((c) => c.path).join(', ');
  return `${name} is not clean: ${[...count(changes.length - fresh.length, 'changed'), ...count(fresh.length, 'new')].join(', ')} (${some}${changes.length > 3 ? ', …' : ''}).`;
}

const sizeOf = (dir) => {
  let sum = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) sum += fs.statSync(path.join(e.parentPath, e.name)).size;
  return sum / 1e6;
};

// What is not committed in the folder `top`, as seen from its clone `to`. The
// settings of a repository can name programs that `git status` runs, so git
// looks at the files with the clone's settings, and never with those of a
// folder that may have come from anybody. Three of them are only copied.
async function changesIn(top, to, signal) {
  const get = (...args) => git(['-C', top, ...args]).then((s) => s.trimEnd(), () => '');
  for (const key of ['core.autocrlf', 'core.eol', 'core.filemode']) {
    const value = await get('config', '--local', '--get', key);
    if (/^(true|false|input|lf|crlf|native)$/i.test(value)) await git(['-C', to, 'config', key, value]);
  }
  const exclude = path.join(to, '.git/info/exclude');
  const theirs = path.resolve(top, await get('rev-parse', '--git-path', 'info/exclude'));
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  if (fs.statSync(theirs, { throwIfNoEntry: false })?.isFile()) fs.copyFileSync(theirs, exclude);
  try {
    // Not into submodules: git would use the settings of each.
    const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty'];
    return parseStatus(await git([`--git-dir=${path.join(to, '.git')}`, `--work-tree=${top}`, ...args], { signal, minutes: 5 }));
  } finally {
    fs.rmSync(exclude, { force: true });
  }
}

// Makes `rel` a real folder in `root`: a link on the way, which a repository
// can have, would lead what is copied to somewhere else on this computer.
function ownFolder(root, rel) {
  let at = root;
  for (const part of rel.split('/').filter((p) => p && p !== '.')) {
    at = path.join(at, part);
    const there = fs.lstatSync(at, { throwIfNoEntry: false });
    if (there?.isDirectory()) continue;
    if (there) fs.rmSync(at, { force: true });
    fs.mkdirSync(at);
  }
}

// A temporary folder with the repositories of one form. `add(text, { ask,
// signal })` takes one: ask(text, keys) puts a question to whoever is there.
export function repoFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-repos-'));
  const drop = () => fs.rmSync(dir, { recursive: true, force: true });
  process.on('exit', drop);
  const items = [];

  function nameFor(source) {
    const base = source.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop().replace(/[^\w.-]/g, '-').replace(/^[.-]+/, '') || 'repo';
    let name = RESERVED.has(base) ? `${base}-repo` : base;
    for (let n = 2; items.some((i) => i.name.toLowerCase() === name.toLowerCase()); n++) name = `${base}-${n}`;
    return name;
  }

  async function local(source, { ask, signal }) {
    const shown = tidy(os.homedir(), source);
    try {
      if (!fs.statSync(source).isDirectory()) throw problem(`${shown} is a file, not the folder of a repository.`);
      fs.accessSync(source, fs.constants.R_OK | fs.constants.X_OK);
    } catch (e) {
      if (!e.code) throw e;
      throw problem(e.code === 'EACCES' || e.code === 'EPERM' ? `Permission denied: ${shown} cannot be read.` : `${shown} does not exist.`);
    }
    let top;
    try {
      top = (await git(['-C', source, 'rev-parse', '--show-toplevel'], { signal })).trimEnd();
    } catch (e) {
      if (!e.git) throw e;
      throw problem(/not a git repository/.test(e.git) ? `${shown} is not a git repository.` : `${shown}: ${e.message}`);
    }
    const name = nameFor(top);
    if (items.some((i) => i.from === top)) throw problem(`${name} is in the list already.`);
    await git(['-C', top, 'rev-parse', '--verify', '-q', 'HEAD'], { signal }).catch(() => {
      throw problem(`${name} has no commits yet.`);
    });
    const to = path.join(dir, name);
    // --no-local: only what the branches reach, not everything in its .git.
    await git(['clone', '-q', '--no-local', '--template=', '--', top, to], { signal, minutes: 10 });
    const changes = await changesIn(top, to, signal);
    let note = '';
    if (changes.length) {
      const key = await ask(`${dirtyText(name, changes)} y: take it as it is, with these · c: only what is committed · n: leave it out`, ['y', 'c', 'n']);
      if (key !== 'y' && key !== 'c') return null;
      note = key === 'y' ? `, with ${changes.length} not committed` : ', only what is committed';
      if (key === 'c') changes.length = 0;
    }
    const here = (await git(['-C', to, 'branch', '--format=%(refname:short)'])).trim();
    for (const ref of (await git(['-C', to, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).split('\n')) {
      const branch = ref.replace('refs/remotes/origin/', '');
      if (branch && branch !== 'HEAD' && branch !== here) await git(['-C', to, 'branch', '-q', '--no-track', '--', branch, ref]);
    }
    const origin = withoutLogin((await git(['-C', top, 'config', '--get', 'remote.origin.url']).catch(() => '')).trim());
    // Not the path on this computer: where it came from, or nothing.
    if (/^(https?|ssh|git):|^[^/]+@[^/]+:/i.test(origin)) await git(['-C', to, 'remote', 'set-url', 'origin', origin]);
    else await git(['-C', to, 'remote', 'remove', 'origin']);
    const root = fs.realpathSync(top);
    for (const { path: file } of changes) {
      if (file.endsWith('/')) continue; // another repository inside of this one
      const [a, b] = [path.join(top, file), path.join(to, file)];
      const there = fs.lstatSync(a, { throwIfNoEntry: false });
      if (there?.isDirectory()) continue; // a submodule
      ownFolder(to, path.dirname(file));
      fs.rmSync(b, { recursive: true, force: true });
      if (!there) continue;
      if (fs.realpathSync(path.dirname(a)) !== path.join(root, path.dirname(file))) throw problem(`${name} changed while it was being copied. Try again.`);
      if (there.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(a), b);
      else fs.copyFileSync(a, b); // its mode too
    }
    return { name, from: top, note };
  }

  async function remote(url, { signal }) {
    const name = nameFor(url);
    const from = withoutLogin(url);
    if (items.some((i) => i.from === from)) throw problem(`${name} is in the list already.`);
    const to = path.join(dir, name);
    try {
      await git(['clone', '-q', '--template=', '--', url, to], { signal, minutes: 10 });
    } catch (e) {
      fs.rmSync(to, { recursive: true, force: true });
      throw e.git ? problem(cloneProblem(url, e.git)) : e;
    }
    await git(['-C', to, 'remote', 'set-url', 'origin', from]);
    return { name, from, note: '' };
  }

  return {
    dir,
    items,
    drop() {
      process.off('exit', drop);
      drop();
    },
    async add(text, how) {
      try {
        return await this.take(text, how);
      } finally {
        // Whatever became of it: only what is in the list stays.
        for (const name of fs.readdirSync(dir)) if (!items.some((i) => i.name === name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    },
    async take(text, how) {
      const source = parseSource(text);
      const item = source.url ? await remote(source.url, how) : await local(source.dir, how);
      if (!item) return null;
      const to = path.join(dir, item.name);
      item.mb = sizeOf(to);
      if (item.mb + items.reduce((n, i) => n + i.mb, 0) > MOST_MB) {
        throw problem(`${item.name} is too large: ${Math.round(item.mb)} MB. A sandbox takes ${MOST_MB} MB of repositories.`);
      }
      item.label = `${item.name} (${item.mb < 1 ? `${Math.ceil(item.mb * 1000)} KB` : `${item.mb < 10 ? item.mb.toFixed(1) : Math.round(item.mb)} MB`}${item.note})`;
      items.push(item);
      return item;
    },
    remove(item) {
      const at = items.indexOf(item);
      if (at < 0) return;
      items.splice(at, 1);
      fs.rmSync(path.join(dir, item.name), { recursive: true, force: true });
    },
  };
}
