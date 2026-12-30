import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newForm, press, keysOf, draw } from '../server/dialog.js';
import { parseProxy, checkChoice, sizeField, sandboxName, endOf, makeSandboxKind } from '../server/sandbox.js';
import { parseConfig } from '../server/config.js';
import { pageRemotes, fieldSpecs } from '../server/remote-config.js';

const type = (form, text) => keysOf(text).map((k) => press(form, k)).filter(Boolean);

test('the form: typing, choices, moving and the buttons', () => {
  const form = newForm({ title: 'T', fields: [{ name: 'a', label: 'Minutes', value: '50' }, { name: 'b', label: 'Size', value: '1', choices: [{ value: '1', label: 'one' }, { value: '2', label: 'two' }] }] });
  assert.deepEqual(type(form, '\x7f\x7f12é'), []);
  assert.equal(form.fields[0].value, '12é');
  type(form, '\x1b[D\x7fx');
  assert.equal(form.fields[0].value, '1xé');
  type(form, '\x0590\b90\t\x1b[C');
  assert.deepEqual(form.fields.map((f) => f.value), ['90', '2']);
  assert.deepEqual(type(form, '\r\r'), ['ok']);
  assert.deepEqual(type(form, ' '), ['ok']);
  // By word, as the terminal sends Backspace with Ctrl, Option and Cmd.
  for (const k of ['\b', '\x1b\x7f', '\x17']) {
    Object.assign(form, { on: 0 });
    Object.assign(form.fields[0], { value: 'me@proxy.example', at: 16 });
    type(form, k);
    assert.equal(form.fields[0].value, 'me@proxy.');
    type(form, k + k);
    assert.equal(form.fields[0].value, '');
  }
  assert.deepEqual(type(form, '\x1b'), ['cancel']);
  // A pasted value, with what terminals put around it, is text.
  assert.ok(draw(form, { color: false }).some((l) => l.includes('Esc: cancel')));
  form.on = 0;
  type(form, '\x1b[200~abc\x1b[201~');
  assert.equal(form.fields[0].value, 'abc');
});

test('the form is a closed box, whatever is in it', () => {
  const form = newForm({ title: 'New sandbox', fields: [{ name: 'a', label: 'Key', value: 'x'.repeat(200), hint: 'some words '.repeat(12) }, { name: 'b', label: 'B', value: '' }] });
  form.problem = 'It did not work out, for a reason that takes more than one line to say in full. '.repeat(2);
  form.busy = 'Checking…';
  for (form.on = 0; form.on < 3; form.on++) for (const l of draw(form, { color: false })) assert.equal([...l].length, 74, l);
  // Nothing moves: as many lines with a problem, a hint or neither.
  const heights = new Set();
  for (const problem of ['', form.problem]) for (const busy of ['', 'x']) for (form.on = 0; form.on < 3; form.on++) heights.add(draw(Object.assign(form, { problem, busy })).length);
  assert.equal(heights.size, 1);
});

const hostKey = `ssh-ed25519 ${'A'.repeat(68)}`;
function files() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-sandbox-'));
  fs.writeFileSync(path.join(dir, 'key'), '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----\n');
  fs.writeFileSync(path.join(dir, 'id.pub'), 'ssh-ed25519 AAAAmine me\n');
  return dir;
}

test('what was typed is checked, and says what is wrong', async () => {
  const dir = files();
  const good = { minutes: '50', plan: 'small', proxy: 'me@proxy.example', key: path.join(dir, 'key'), hostKey: '' };
  const remote = { proxy: 'me@proxy.example', proxyExit: '192.0.2.9' };
  const env = { expandHome: (p) => p, known: () => hostKey, resolve: async () => [{ address: '192.0.2.1', family: 4 }, { address: '2001:db8::1', family: 6 }] };
  const choice = await checkChoice(good, remote, env);
  assert.deepEqual(choice.proxy, { user: 'me', host: 'proxy.example', port: 22, addresses: ['2001:db8::1', '192.0.2.1'], hostKey, exit: '192.0.2.9' });
  assert.equal((await checkChoice({ ...good, hostKey: `${hostKey} a comment` }, remote, { ...env, known: () => null })).proxy.hostKey, hostKey);
  // The address to be seen as is that of the configured proxy, not of another.
  assert.equal((await checkChoice({ ...good, proxy: 'me@other.example' }, remote, env)).proxy.exit, 'any');
  for (const [change, says] of [
    [{ minutes: '4' }, /Minutes/], [{ minutes: '1e3' }, /Minutes/], [{ minutes: '' }, /Minutes/], [{ proxy: 'x' }, /user@host/], [{ proxy: '-o@h' }, /user@host/],
    [{ key: '/nowhere' }, /cannot read/], [{ key: path.join(dir, 'id.pub') }, /not an OpenSSH private key/], [{ hostKey: 'ssh-rsa A' }, /Host key/],
  ]) await assert.rejects(checkChoice({ ...good, ...change }, remote, env), says);
  await assert.rejects(checkChoice(good, remote, { ...env, known: () => null }), /does not know the server/);
  assert.deepEqual(parseProxy('me@[2001:db8::1]:2222'), { user: 'me', host: '2001:db8::1', port: 2222 });
  assert.equal(parseProxy('me@h:70000'), null);
  fs.rmSync(dir, { recursive: true });
});

test('the end of its time is in the name', () => {
  assert.equal(endOf(sandboxName('agent-sandbox', 1798600000)), 1798600000000);
  assert.equal(endOf('new-1a2b3c4d'), null);
  assert.equal(endOf('agent-sandbox-base'), null);
});

const CONFIG = `remotes:
  sandbox:
    kind: sandbox
    label: Sandbox
    controller: [ssh, gateway]
    image: img
    loadKey: load-tunnel-key
    identity: ~/.ssh/id
    proxy: me@proxy.example
    proxyKey: ~/k
`;
test('its config: 50 minutes by default, and the page is told that it asks', () => {
  const { sandbox } = parseConfig(CONFIG).remotes;
  assert.equal(sandbox.minutes, 50);
  assert.equal(sandbox.proxyExit, 'any');
  assert.equal(sandbox.selfDestruct, null);
  assert.throws(() => parseConfig(`${CONFIG}    selfDestruct: 'rm -rf x'\n`), /selfDestruct: must be the name/);
  const [page] = pageRemotes({ sandbox });
  assert.equal(page.asks, true);
  assert.equal(page.paid, false);
  assert.ok(!JSON.stringify(page).includes('proxy.example'));
  assert.throws(() => parseConfig(`${CONFIG}    minutes: 2\n`), /minutes: must be an integer from 5/);
});

// A gateway that keeps its VMs and disks in a file, and writes down what it was asked.
const GATEWAY = `
const fs = require('fs'), dir = process.argv[2], a = process.argv.slice(3), f = dir + '/state.json';
const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : { vms: [], volumes: [] };
const input = a[0] === 'vm-exec' ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(dir + '/calls', JSON.stringify({ a, input }) + '\\n');
const say = (d) => { fs.writeFileSync(f, JSON.stringify(s)); console.log(JSON.stringify(d)); };
const lose = dir + '/lose-' + (a.at(-1) === 'arm' ? 'arm' : a[0]);
const lost = () => fs.existsSync(lose) && (fs.rmSync(lose), fs.writeFileSync(f, JSON.stringify(s)), process.exit(255));
if (a[0] === 'volumes' && fs.existsSync(dir + '/flaky')) { fs.rmSync(dir + '/flaky'); console.log(JSON.stringify({ Error: { message: 'invalid volume', exit_code: 4 } })); }
else if (a[0] === 'vms') { say({ Vms: { vms: s.vms } }); }
else if (a[0] === 'vm') say({ Vm: { name: a[1], address: 'unknown', ipv4: '192.0.2.7' } });
else if (a[0] === 'volumes') say({ Volumes: { volumes: s.volumes } });
else if (a[0] === 'volume-create') { s.volumes.push({ name: a[1], status: 'available' }); lost(); say({ VolumeCreated: {} }); }
else if (a[0] === 'vm-create') { s.vms.push({ name: a[1], address: 'unknown' }); lost(); say({ VmCreated: {} }); }
else if (a[0] === 'vm-delete') { s.vms = s.vms.filter((v) => v.name !== a[1]); say({ ok: 1 }); }
else if (a[0] === 'volume-delete') { s.volumes = s.volumes.filter((v) => v.name !== a[1]); say({ ok: 1 }); }
else if (a[0] === 'self-destruct-register') { lost(); say({ SelfDestructRegistered: { url: 'https://gateway.example/self-destruct/v1' } }); }
else if (a.includes('self-destruct') && a.includes('new')) say({ VmExec: { exit: 0, stdout: 'ab'.repeat(32) + '\\n' } });
else if (a.includes('self-destruct') && fs.existsSync(dir + '/no-arm')) say({ VmExec: { exit: 1, stdout: 'The gateway did not confirm it: it answered 401\\n' } });
else if (a.includes('self-destruct')) { lost(); say({ VmExec: { exit: 0, stdout: fs.existsSync(dir + '/odd-arm') ? '' : 'Armed for ' + /ends (\\d+)/.exec(input)[1] + '.\\n' } }); }
else if (a.includes('load-tunnel-key')) say({ VmExec: fs.existsSync(dir + '/no-proxy') ? { exit: 1, stdout: 'The tunnel did not open.' } : { exit: 0, stdout: 'Loaded' } });
else if (a.includes('bash')) say({ VmExec: { exit: 0, stdout: '${hostKey} root@x\\n' } });
else say({ VmExec: { exit: 0, stdout: '' } });
`;
function setup() {
  const extra = [];
  const dir = files();
  fs.writeFileSync(path.join(dir, 'gateway.cjs'), GATEWAY);
  const kind = makeSandboxKind({ expandHome: (p) => p, resolve: async (h) => [{ address: h === 'gateway.example' ? '192.0.2.50' : '?' }, { address: '2001:db8::50' }], knownHosts: path.join(dir, 'known'), pause: async () => {}, run: async (...a) => (extra.push(['run', a[3], a[4].stdin]), { code: extra.length < 2 ? 255 : 0, err: 'lost' }), send: async (...a) => (extra.push(['send', a[3], a[4]]), null) });
  const remote = { controller: [process.execPath, path.join(dir, 'gateway.cjs'), dir], image: 'img', loadKey: 'load-tunnel-key', diskGb: 10, gatewayKey: 'gw', hostPrefix: 'agent-sandbox', identity: path.join(dir, 'id') };
  const choice = { minutes: 50, plan: 'small', key: 'KEY', proxy: { user: 'me', host: 'p', port: 22, addresses: ['192.0.2.1'], hostKey, exit: 'any' } };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { dir, kind, remote, choice, state, calls, extra };
}

test('a sandbox is made, found and deleted with its disk', async () => {
  const { dir, kind, remote, choice, state, calls } = setup();
  let named = null;
  const m = await kind.create(remote, 'new-x', () => {}, { choice, named: (h) => (named = h) });
  assert.equal(m.host, named);
  assert.ok(Math.abs(endOf(m.host) - Date.now() - 50 * 60000) < 20000);
  assert.equal(fs.readFileSync(path.join(dir, 'known'), 'utf8'), `192.0.2.7 ${hostKey}\n`);
  const seen = calls();
  // The secret goes to stdin, never into the words of a command; and our key is in before the proxy's.
  assert.ok(!seen.some((c) => c.a.join(' ').includes('self-destruct')));
  assert.ok(!seen.some((c) => c.a.join(' ').includes('KEY')));
  const at = (word) => seen.findIndex((c) => c.a.includes(word));
  assert.ok(at('bash') > 0 && at('bash') < at('load-tunnel-key'));
  assert.match(seen[at('bash')].a.at(-1), /^set -eu\n/); // quoted once, by the call, for ssh
  assert.match(seen[at('bash')].input, /^\d{10}\n$/);
  assert.equal(seen.filter((c) => c.a.includes('bash'))[1].input, 'ssh-ed25519 AAAAmine me\n');
  assert.equal(seen[at('load-tunnel-key')].input, `egress-proxy 1\naddress 192.0.2.1\nport 22\nuser me\nhostkey ${hostKey}\nexit any\nKEY\n`);
  assert.equal((await kind.lookup(remote, m.host)).address, '192.0.2.7');
  await kind.remove(remote, m.host);
  assert.deepEqual(state(), { vms: [], volumes: [] });
  assert.match((await kind.lookup(remote, m.host)).gone, /is gone/);
  fs.rmSync(dir, { recursive: true });
});

test('it is set to delete itself before anybody gets in, or it is not made', async () => {
  const { dir, kind, remote, choice, state, calls } = setup();
  remote.selfDestruct = 'self-destruct';
  for (const what of ['self-destruct-register', 'arm']) fs.writeFileSync(path.join(dir, `lose-${what}`), '');
  const m = await kind.create(remote, 'new-x', () => {}, { choice, named() {} });
  const seen = calls();
  const all = (test) => seen.flatMap((c, i) => (test(c) ? [i] : []));
  const registered = all((c) => c.a[0] === 'self-destruct-register');
  assert.equal(registered.length, 2); // the lost answer was asked for again, with the same words
  for (const i of registered) assert.deepEqual(seen[i].a, ['self-destruct-register', m.host, '--volume', `${m.host}-disk`, '--key-sha256', 'ab'.repeat(32)]);
  const [arm, again] = all((c) => c.a.at(-1) === 'arm');
  assert.equal(seen[again].input, seen[arm].input);
  assert.equal(seen[arm].input, `self-destruct 1\nends ${endOf(m.host) / 1000}\nurl https://gateway.example/self-destruct/v1\naddress 192.0.2.50\naddress 2001:db8::50\n`);
  // Neither our key nor the tunnel's is there before.
  assert.ok(registered[1] < arm && again < Math.min(...all((c) => c.input.includes('AAAAmine') || c.input.includes('KEY'))));
  await kind.remove(remote, m.host);

  fs.writeFileSync(path.join(dir, 'no-arm'), '');
  fs.rmSync(path.join(dir, 'calls'));
  const said = [];
  await assert.rejects(kind.create(remote, 'new-x', (t) => said.push(t), { choice, named() {} }), /No sandbox was made/);
  assert.ok(said.some((t) => /cannot delete itself: .*answered 401/.test(t)), said.join('|'));
  assert.ok(!calls().some((c) => c.input.includes('AAAAmine') || c.input.includes('KEY')));
  assert.deepEqual(state(), { vms: [], volumes: [] });
  // Nor is it believed without its word for this very end.
  fs.rmSync(path.join(dir, 'no-arm'));
  fs.writeFileSync(path.join(dir, 'odd-arm'), '');
  await assert.rejects(kind.create(remote, 'new-x', () => {}, { choice, named() {} }), /No sandbox was made/);
  assert.deepEqual(state(), { vms: [], volumes: [] });
  fs.rmSync(dir, { recursive: true });
});

test('a lost answer makes no second machine, and a proxy that fails leaves none', async () => {
  const { dir, kind, remote, choice, state } = setup();
  fs.writeFileSync(path.join(dir, 'lose-vm-create'), '');
  fs.writeFileSync(path.join(dir, 'flaky'), ''); // one list that fails is asked for again
  const m = await kind.create(remote, 'new-x', () => {}, { choice, named() {} });
  assert.equal(state().vms.length, 1);
  await kind.remove(remote, m.host);
  fs.writeFileSync(path.join(dir, 'no-proxy'), '');
  const said = [];
  await assert.rejects(kind.create(remote, 'new-x', (t) => said.push(t), { choice, named() {} }), /No sandbox was made/);
  assert.ok(said.some((t) => t.includes('The tunnel did not open')));
  assert.deepEqual(state(), { vms: [], volumes: [] });
  fs.rmSync(dir, { recursive: true });
});

test('logins and repositories are there before anybody is let in; a lost connection is tried again', async () => {
  const { dir, kind, remote, choice, extra } = setup();
  let dropped = false;
  const said = [];
  Object.assign(choice, { names: ['claude'], signins: { files: {}, env: { A: 'LOGIN' }, until: [] }, repos: [{ name: 'one' }], folder: { dir: '/tmp/x', drop: () => (dropped = true) } });
  await kind.create(remote, 'new-x', (t) => said.push(t), { choice, named() {} });
  assert.deepEqual(extra.map((e) => e[0]), ['run', 'run', 'send', 'run']);
  assert.ok(extra[0][2].includes('LOGIN') && !extra[0][1].includes('LOGIN') && !said.join().includes('LOGIN'));
  assert.equal(extra[2][1], '/tmp/x');
  assert.deepEqual(extra[2][2], ['one']);
  assert.equal(extra[3][2], 'Signed in\tClaude\nRepositories\t~/one\n');
  assert.ok(dropped);
  assert.match(said.at(-1), /Ready/);
  fs.rmSync(dir, { recursive: true });
});

test('what is particular to one setup comes from its config, or is asked', async () => {
  const bare = parseConfig(CONFIG.replace(/ {4}proxy.*\n/g, '')).remotes.sandbox;
  assert.deepEqual([bare.proxy, bare.proxyKey, bare.plan, bare.sizes, bare.signIns], [null, null, null, null, []]);
  assert.deepEqual([sizeField(bare).value, sizeField(bare).choices], ['', undefined]);
  const env = { expandHome: (p) => p, known: () => hostKey, resolve: async () => [{ address: '192.0.2.1', family: 4 }] };
  const dir = files();
  const typed = { minutes: '50', plan: 'small', proxy: 'me@proxy.example', key: path.join(dir, 'key'), hostKey: '' };
  assert.equal((await checkChoice(typed, bare, env)).proxy.exit, 'any');
  await assert.rejects(checkChoice({ ...typed, plan: '' }, bare, env), /Size/);
  await assert.rejects(checkChoice({ ...typed, key: '' }, bare, env), /Tunnel key/);
  fs.rmSync(dir, { recursive: true });

  const full = parseConfig(`${CONFIG}    sizes: { small: Small one, big: Big one }\n    plan: big\n    signIns: [codex]\n`).remotes.sandbox;
  assert.deepEqual(sizeField(full), { value: 'big', choices: [{ value: 'small', label: 'Small one' }, { value: 'big', label: 'Big one' }] });
  assert.equal(sizeField({ ...full, plan: null }).value, 'small');
  assert.deepEqual(sizeField({ ...full, plan: 'other' }).choices.at(-1), { value: 'other', label: 'other' });
  assert.throws(() => parseConfig(`${CONFIG}    signIns: [nobody]\n`), /signIns: must be a list/);
  assert.throws(() => parseConfig(`${CONFIG}    sizes: [a]\n`), /sizes: must be a mapping/);
  const specs = fieldSpecs().sandbox;
  assert.equal(specs.find((s) => s.field === 'signIns').type, 'words');
  assert.ok(!specs.some((s) => s.field === 'sizes'));
});

test('an answer without a list does not say that a machine is gone', async () => {
  const { dir, kind } = setup();
  fs.writeFileSync(path.join(dir, 'odd.cjs'), 'console.log(JSON.stringify({ Something: { else: 1 } }))');
  await assert.rejects(kind.remove({ controller: [process.execPath, path.join(dir, 'odd.cjs')] }, sandboxName('agent-sandbox', 1700000000)), /no such list/);
  fs.rmSync(dir, { recursive: true });
});
