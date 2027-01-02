// Sandboxes: a kind of remote machine (see remote-kinds.js) where nobody has
// root and everything goes out through a proxy, for a limited time.
//
// The controller is a gateway that takes `volume-create`, `vm-create`,
// `vm-exec` and so on, and answers with one JSON document. A sandbox is a VM
// and its disk, cloned from an image in which `ubuntu` has no root and only
// the gateway's key signs in. Before the first ssh this puts our public key
// there, takes the host key from there, and hands over the proxy with its
// key, which the image takes once and keeps in memory, away from `ubuntu`.
//
// The end of its time is in the name, <prefix>-<8 hex>-<unix time>, so that
// whoever can list the VMs knows which are overdue, without this computer.
import fs from 'node:fs';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { shellQuote } from './agent-resume.js';
import { STATE_DIR } from './paths.js';
import { runForm } from './dialog.js';
import { repoFolder } from './repos.js';
import { SIGNINS, signinsFor, WRITE_SIGNINS } from './signins.js';
import { runOnMachine, sshArgs } from './remote-ssh.js';

// Functions, not constants, down to the kind: remote-kinds.js and remote-ssh.js
// import this file and are imported by it, so it may be called before it has run.
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
const problem = (text, code = 1) => Object.assign(new Error(text), { code });

export const MIN_MINUTES = 5;
export const MAX_MINUTES = 7 * 24 * 60;

// The sizes to choose from: `sizes` of the config, and its `plan` if that is
// not among them. None: a plan's name is typed.
export function sizeField(remote) {
  const choices = Object.entries(remote.sizes ?? {}).map(([value, label]) => ({ value, label }));
  if (remote.plan && !remote.sizes?.[remote.plan]) choices.push({ value: remote.plan, label: remote.plan });
  const value = remote.plan ?? choices[0]?.value ?? '';
  return choices.length ? { value, choices } : { value, hint: "The name of one of the provider's plans." };
}

// --- The gateway ------------------------------------------------------------

// Every key of a JSON value whose name is `key`, the first one found.
function deep(v, key) {
  if (!v || typeof v !== 'object') return undefined;
  if (v[key] !== undefined && v[key] !== null) return v[key];
  for (const x of Object.values(v)) {
    const found = deep(x, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

// Run one command of the gateway: its document, or an error (code 255 when it
// could not be reached). Not over a shared ssh connection, as it ends those.
function call(remote, args, { stdin = '', limitMs = 90000 } = {}) {
  const [cmd, ...pre] = remote.controller;
  const viaSsh = path.basename(cmd) === 'ssh';
  const options = viaSsh ? ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no'] : [];
  return new Promise((resolve, reject) => {
    // Its own process group: a tab closing in the middle does not cut it off.
    const child = spawn(cmd, [...options, ...pre, ...(viaSsh ? args.map(shellQuote) : args)], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '';
    let err = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
    }, limitMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(problem(`Could not run ${cmd}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late) return reject(problem(`${args[0]} gave no answer in ${limitMs / 1000}s`, 255));
      let doc;
      try {
        doc = JSON.parse(out);
      } catch {
        return reject(problem(err.trim().split('\n').pop() || `${args[0]} gave no answer (exit ${code})`, 255));
      }
      if (doc.Error) return reject(problem(`${args[0]}: ${doc.Error.message}`, doc.Error.exit_code === 255 ? 254 : 1));
      resolve(doc);
    });
  });
}

// The same for what only looks: tried again whatever went wrong. A list also
// fails when something in it is deleted, by anybody, while it is being made.
async function look(remote, args, sleep) {
  for (let tries = 1; ; tries++) {
    try {
      return await call(remote, args);
    } catch (e) {
      if (tries === 4) throw e;
      await sleep(2000 * tries);
    }
  }
}

// The list in such an answer. One without it does not say that nothing is there.
async function list(remote, what, sleep) {
  const found = deep(await look(remote, [what], sleep), what);
  if (!Array.isArray(found)) throw problem(`${what}: the gateway's answer has no such list`, 255);
  return found;
}
const findVm = async (remote, host, sleep) => (await list(remote, 'vms', sleep)).find((v) => v.name === host) ?? null;
const findDisk = async (remote, host, sleep) => (await list(remote, 'volumes', sleep)).find((v) => v.name === diskName(host)) ?? null;
const diskName = (host) => `${host}-disk`;

// Make something under a name of its own. When the answer got lost, it is
// looked for, and only asked for again when it is not there.
async function makeOnce(remote, args, find, sleep) {
  try {
    await call(remote, args);
  } catch (e) {
    if (e.code !== 255) throw e;
    await sleep(5000);
    if (!(await find())) await call(remote, args);
  }
}

// Run a command on the VM as ubuntu -> { exit, stdout, stderr }.
async function onVm(remote, host, words, { stdin = '', seconds = 60 } = {}) {
  const doc = await call(remote, ['vm-exec', host, '--timeout', String(seconds), '--', ...words], { stdin, limitMs: (seconds + 30) * 1000 });
  if (!doc.VmExec) throw problem('vm-exec gave an unexpected answer');
  return { exit: doc.VmExec.exit, stdout: doc.VmExec.stdout ?? '', stderr: doc.VmExec.stderr ?? '' };
}

async function until(what, seconds, test, sleep) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const got = await test();
    if (got) return got;
    if (Date.now() > end) throw problem(`${what} took longer than ${Math.round(seconds / 60)} minutes`);
    await sleep(3000);
  }
}

// --- The name and the time in it ----------------------------------------------

const NAME = /^[a-z][a-z0-9-]*-([0-9a-f]{8})-(\d{10})$/;
export const sandboxName = (prefix, endsAt) => `${prefix}-${randomBytes(4).toString('hex')}-${endsAt}`;
// Unix ms at which it is over, or null for a name without a time.
export function endOf(host) {
  return NAME.test(host) ? Number(NAME.exec(host)[2]) * 1000 : null;
}

// --- What the form asks -----------------------------------------------------

// "user@host:22" -> { user, host, port }, or null.
export function parseProxy(text) {
  const m = /^([a-z_][a-z0-9_.-]{0,31})@(\[[0-9a-f:]+\]|[a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?$/i.exec(String(text).trim());
  if (!m) return null;
  const port = Number(m[3] ?? 22);
  if (port < 1 || port > 65535) return null;
  return { user: m[1], host: m[2].replace(/^\[|\]$/g, ''), port };
}

const HOST_KEY = /^ssh-ed25519 [A-Za-z0-9+/]{60,80}={0,2}$/;

// The key that this computer knows the proxy's server by.
function knownHostKey(host, port) {
  const out = spawnSync('ssh-keygen', ['-F', port === 22 ? host : `[${host}]:${port}`], { encoding: 'utf8' }).stdout ?? '';
  for (const line of out.split('\n')) {
    const words = line.trim().split(/\s+/);
    if (!line.startsWith('#') && !line.startsWith('@') && words[1] === 'ssh-ed25519') return `ssh-ed25519 ${words[2]}`;
  }
  return null;
}

// Checks what was typed -> what create() needs; throws a sentence to show.
// `remote`: its config, whose exit address and host key are those of its own proxy.
export async function checkChoice(v, remote, { expandHome, signIns = signinsFor, known = knownHostKey, resolve = (h) => dns.lookup(h, { all: true }) }) {
  const minutes = /^\d{1,5}$/.test(v.minutes) ? Number(v.minutes) : 0;
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) throw problem(`Minutes: a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}.`);
  if (!/^[\w.-]+$/.test(v.plan) || v.plan.startsWith('-')) throw problem('Size: the name of a plan.');
  const proxy = parseProxy(v.proxy);
  if (!proxy) throw problem('SSH tunnel: write it as user@host or user@host:port.');
  if (!v.key) throw problem('Tunnel key: the file of the private key for the SSH tunnel.');
  let key;
  try {
    key = fs.readFileSync(expandHome(v.key), 'utf8');
  } catch (e) {
    throw problem(`Tunnel key: cannot read ${v.key} (${e.code ?? e.message}).`);
  }
  if (!key.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----') || key.length > 16384) throw problem(`Tunnel key: ${v.key} is not an OpenSSH private key.`);
  const own = parseProxy(remote.proxy);
  const same = own?.host === proxy.host && own.port === proxy.port;
  const hostKey = v.hostKey.split(/\s+/).slice(0, 2).join(' ') || (same && remote.proxyHostKey) || known(proxy.host, proxy.port);
  if (!hostKey) throw problem(`This computer does not know the server ${proxy.host}. Fill in its host key: ssh-ed25519 AAAA…`);
  if (!HOST_KEY.test(hostKey)) throw problem('Host key: it looks like ssh-ed25519 AAAA…');
  let addresses;
  try {
    addresses = net.isIP(proxy.host) ? [{ address: proxy.host, family: net.isIP(proxy.host) }] : await resolve(proxy.host);
  } catch {
    throw problem(`SSH tunnel: ${proxy.host} has no address.`);
  }
  // The sandbox has no names before its proxy is there, so it gets numbers.
  addresses = [...addresses].sort((a, b) => b.family - a.family).map((a) => a.address);
  const names = Object.keys(SIGNINS).filter((n) => v[n]);
  const signins = names.length ? await signIns(names, remote, Date.now() + minutes * 60000) : null;
  return { minutes, signins, names, repos: v.repos ?? [], plan: v.plan, proxy: { ...proxy, addresses, hostKey, exit: same ? remote.proxyExit : 'any' }, key };
}

const loaderInput = ({ proxy, key }, address) =>
  `egress-proxy 1\naddress ${address}\nport ${proxy.port}\nuser ${proxy.user}\nhostkey ${proxy.hostKey}\nexit ${proxy.exit}\n${key.endsWith('\n') ? key : `${key}\n`}`;

// Run there as ubuntu, the end of its time coming first.
const SETTLE = `set -eu
IFS= read -r ends
# ssh answers before the first boot is done; this unit is its last step.
for i in $(seq 40); do [ -n "$(systemctl show -P ExecMainExitTimestamp worker-grow-disk.service)" ] && break; sleep 1; done
if sudo -n true 2>/dev/null </dev/null; then echo "ubuntu has root there: that is no sandbox image" >&2; exit 3; fi
umask 077
mkdir -p ~/.sandbox; printf '%s\\n' "$ends" > ~/.sandbox/ends
cat /etc/ssh/ssh_host_ed25519_key.pub`;
// The same, for our public key.
const LET_IN = `set -eu
IFS= read -r key
umask 077
grep -qxF "$key" ~/.ssh/authorized_keys || printf '%s\\n' "$key" >> ~/.ssh/authorized_keys`;

// Has the sandbox ask for its own deletion at the end, with a key that it makes
// itself and that is good for nothing else. The gateway gets the hash of it, and
// the sandbox tries it out before it says yes. Until this is done nobody but the
// gateway gets in, as the first orders are the only ones that it takes.
async function armSelfDestruct(remote, host, endsAt, { sleep, resolve }) {
  // An answer that got lost is asked for again: each step can be repeated.
  const twice = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (e.code !== 255) throw e;
      await sleep(5000);
      return fn();
    }
  };
  const order = async (word, stdin = '') => {
    const r = await twice(() => onVm(remote, host, [remote.selfDestruct, word], { stdin, seconds: 110 }));
    if (r.exit !== 0) throw problem(`It cannot delete itself: ${`${r.stdout}${r.stderr}`.trim().split('\n').pop() || `${word} ended with ${r.exit}`}`);
    return r.stdout.trim();
  };
  const hash = await order('new');
  if (!/^[0-9a-f]{64}$/.test(hash)) throw problem('It cannot delete itself: it made no key.');
  const url = deep(await twice(() => call(remote, ['self-destruct-register', host, '--volume', diskName(host), '--key-sha256', hash])), 'url');
  if (typeof url !== 'string' || !/^https:\/\/[^\s]+$/.test(url)) throw problem("It cannot delete itself: the gateway's answer has no url.");
  // It has no names before its tunnel is there, so it gets numbers.
  const addresses = (await resolve(new URL(url).hostname)).map((a) => a.address).slice(0, 4);
  const armed = await order('arm', `self-destruct 1\nends ${endsAt}\nurl ${url}\n${addresses.map((a) => `address ${a}\n`).join('')}`);
  if (armed !== `Armed for ${endsAt}.`) throw problem(`It cannot delete itself: it said ${JSON.stringify(armed.slice(0, 80))}`);
}

// Unpacks the repositories in its home. Straight from here to there: they may
// be large, and the gateway takes only so much.
function sendRepos(remote, host, address, dir, names) {
  return new Promise((resolve) => {
    const pack = spawn('tar', ['-C', dir, '-czf', '-', '--', ...names], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const ssh = spawn('ssh', ['-o', 'BatchMode=yes', ...sshArgs(remote, host, address), 'tar -xzf - --no-same-owner --warning=no-unknown-keyword -C ~'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    let packed = null;
    for (const child of [pack, ssh]) child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    pack.on('error', (e) => (err += e.message));
    pack.on('close', (code) => (packed = code));
    ssh.on('error', (e) => resolve(e.message));
    ssh.stdin.on('error', () => {});
    pack.stdout.pipe(ssh.stdin);
    ssh.on('close', (code) => {
      pack.kill();
      resolve(code === 0 && !packed ? null : err.trim().split('\n').pop() || `it ended with ${code}`);
    });
  });
}

// --- The kind ---------------------------------------------------------------

export function makeSandboxKind({ expandHome, knownHosts = path.join(STATE_DIR, 'known_hosts'), pause = sleep, run = runOnMachine, send = sendRepos, resolve = (h) => dns.lookup(h, { all: true }) }) {
  // A new VM can be listed with the address "unknown" for minutes, when asking
  // for that one alone gives it.
  const vmOf = async (remote, host) => {
    const vm = await findVm(remote, host, pause);
    if (!vm || net.isIP(vm.address ?? '')) return vm;
    const one = await call(remote, ['vm', host]).catch(() => null);
    return { ...vm, address: [deep(one, 'address'), deep(one, 'ipv4')].find((a) => net.isIP(String(a ?? ''))) ?? null };
  };
  const diskOf = (remote, host) => findDisk(remote, host, pause);
  const poll = (what, seconds, test) => until(what, seconds, test, pause);
  const once = (remote, args, find) => makeOnce(remote, args, find, pause);
  const kind = {
    noun: 'VM',
    lookupWhat: 'whether it is there',
    lifetime: () => 'deleted when its time is up',
    newHost: () => `new-${randomBytes(4).toString('hex')}`,
    title: (host) => `sandbox-${(NAME.exec(host)?.[1] ?? 'new').slice(0, 4)}`,
    user: () => 'ubuntu',
    namedByCreate: true,
    keepAlive: false,
    knownHostKey: true,
    endOf,

    // Asks for what a new one is to be like; null: not wanted after all.
    async ask(remote) {
      const repos = repoFolder();
      const choice = await runForm(
        {
          title: 'New sandbox',
          fields: [
            { name: 'minutes', label: 'Minutes', value: String(remote.minutes), hint: 'After that it is deleted, with everything in it.' },
            { name: 'plan', label: 'Size', ...sizeField(remote) },
            { name: 'proxy', label: 'SSH tunnel', value: remote.proxy ?? '', hint: 'The SSH tunnel for going to the internet. Traffic leaves through it, or not at all.' },
            { name: 'key', label: 'Tunnel key', value: remote.proxyKey ?? '', hint: 'A file on this computer. Kept in memory there, where nobody in the sandbox can read it.' },
            { name: 'hostKey', label: 'Host key', value: '', hint: 'Optional. The sandbox makes sure that the tunnel\'s server has this key. Empty: the key that this computer knows it by.' },
            ...Object.entries(SIGNINS).map(([name, { label }]) => ({ name, label: `${label} auth`, value: Boolean(remote.signIns?.includes(name)), check: true, hint: 'Space: yes or no. Signed in there as you: whoever works in the sandbox can use that login, and read it.' })),
            { name: 'repos', label: 'Repository', value: '', list: repos, hint: 'A folder on this computer, or an address: https://… or git@host:path. Enter adds it. Backspace in the empty field takes the last one out.' },
          ],
        },
        (values) => checkChoice(values, remote, { expandHome }),
      );
      if (choice) return { ...choice, folder: repos };
      repos.drop();
      return null;
    },

    async lookup(remote, host) {
      const end = endOf(host);
      if (!end) return { none: true };
      const vm = await vmOf(remote, host);
      if (vm?.address) return { address: vm.address, upSince: null, fresh: false };
      if (vm) return { making: () => poll(`Starting ${host}`, 300, async () => ((await vmOf(remote, host))?.address ? kind.lookup(remote, host) : null)) };
      return { gone: Date.now() > end ? 'The time of this sandbox was up, and it was deleted.' : 'This sandbox is gone.' };
    },

    // `named(host)`: called before anything exists that costs money.
    async create(remote, _host, say, { choice, named }) {
      const endsAt = Math.floor(Date.now() / 1000) + choice.minutes * 60;
      const host = sandboxName(remote.hostPrefix, endsAt);
      const publicKey = fs.readFileSync(`${remote.identity}.pub`, 'utf8').trim();
      if (!/^(ssh|ecdsa)-[^\n]+$/.test(publicKey)) throw problem(`${remote.identity}.pub is not one public key.`);
      named(host);
      const started = Date.now();
      const step = (text) => say?.(`${text} (${Math.round((Date.now() - started) / 1000)}s)`);
      try {
        say?.(`Making a sandbox for ${choice.minutes} minutes; this takes about two.`);
        step('Copying its disk…');
        await once(remote, ['volume-create', diskName(host), '--size', String(remote.diskGb), '--snapshot', remote.image], () => diskOf(remote, host));
        await poll('Copying the disk', 300, async () => (await diskOf(remote, host))?.status === 'available');
        step('Starting it…');
        await once(remote, ['vm-create', host, '--plan', choice.plan, '--boot-volume', diskName(host), '--key', remote.gatewayKey], () => vmOf(remote, host));
        await poll('Starting', 300, () => onVm(remote, host, ['true'], { seconds: 20 }).then((r) => r.exit === 0, () => false));
        step('Setting it up…');
        const settled = await onVm(remote, host, ['bash', '-c', SETTLE], { stdin: `${endsAt}\n` });
        const hostKey = /^(ssh-ed25519 [A-Za-z0-9+/=]+)/m.exec(settled.stdout)?.[1];
        if (settled.exit !== 0 || !hostKey) throw problem(`It could not be set up: ${settled.stderr.trim() || 'no host key'}`);
        if (remote.selfDestruct) {
          step('Having it delete itself at the end…');
          await armSelfDestruct(remote, host, endsAt, { sleep: pause, resolve });
        }
        const isIn = await onVm(remote, host, ['bash', '-c', LET_IN], { stdin: `${publicKey}\n` });
        if (isIn.exit !== 0) throw problem(`This computer was not let in: ${isIn.stderr.trim()}`);
        step(`Opening the SSH tunnel to ${choice.proxy.host}…`);
        let said = '';
        let isOut = false;
        for (const address of choice.proxy.addresses) {
          const r = await onVm(remote, host, [remote.loadKey], { stdin: loaderInput(choice, address), seconds: 200 });
          said = `${r.stdout}${r.stderr}`.trim();
          isOut = r.exit === 0;
          if (isOut) break;
          say?.(said.split('\n').pop(), '33');
        }
        if (!isOut) throw problem(`The SSH tunnel did not open: ${said.split('\n').pop()}`);
        const address = await poll('Getting an address', 180, async () => (await vmOf(remote, host))?.address);
        // Known from the gateway, so the first ssh does not have to believe anything.
        fs.mkdirSync(path.dirname(knownHosts), { recursive: true, mode: 0o700 });
        spawnSync('ssh-keygen', ['-R', address, '-f', knownHosts], { stdio: 'ignore' });
        fs.appendFileSync(knownHosts, `${address} ${hostKey}\n`, { mode: 0o600 });
        fs.chmodSync(knownHosts, 0o600);
        const { signins, repos = [] } = choice;
        const again = async (what, fn) => {
          for (let tries = 1; ; tries++) {
            const wrong = await fn();
            if (!wrong) return;
            if (tries === 3) throw problem(`${what}: ${wrong}`);
            await pause(3000);
          }
        };
        if (signins) {
          step(`Signing in ${choice.names.map((n) => SIGNINS[n].label).join(', ')}…`);
          await again('It could not be signed in', async () => {
            const r = await run(remote, host, address, WRITE_SIGNINS, { stdin: JSON.stringify({ files: signins.files, env: signins.env }) });
            return r.code === 0 ? null : r.err.trim().split('\n').pop() || `it ended with ${r.code}`;
          });
          for (const text of signins.until) say?.(text, '33');
        }
        if (repos.length) {
          step(`Copying ${repos.map((r) => r.name).join(', ')} there…`);
          await again('The repositories could not be copied', () => send(remote, host, address, choice.folder.dir, repos.map((r) => r.name)));
        }
        const has = [
          ...(signins ? [`Signed in\t${choice.names.map((n) => SIGNINS[n].label).join(', ')}`] : []),
          ...(repos.length ? [`Repositories\t${repos.map((r) => `~/${r.name}`).join(' ')}`] : []),
        ];
        if (has.length) await run(remote, host, address, 'cat > ~/.sandbox/has', { stdin: `${has.join('\n')}\n` }); // the greeting lists it
        step('Ready.');
        return { host, address, upSince: Math.floor(Date.now() / 1000), fresh: false };
      } catch (e) {
        say?.(`${e.message}`, '31');
        say?.('Deleting what was made of it…');
        await kind.remove(remote, host);
        throw problem('No sandbox was made.');
      } finally {
        choice.folder?.drop();
      }
    },

    // The VM and its disk, whichever is there; done when both are gone.
    async remove(remote, host) {
      if (!endOf(host)) return;
      const gone = async (find, args) => {
        await poll(`Deleting ${args[1]}`, 240, async () => {
          if (!(await find(remote, host))) return true;
          await call(remote, [...args, '--confirm-destructive']).catch(() => {}); // still busy, or going already
          return false;
        });
      };
      await gone(vmOf, ['vm-delete', host]);
      await gone(diskOf, ['volume-delete', diskName(host)]);
    },
  };
  return kind;
}
