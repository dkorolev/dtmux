import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-sweep-'));
process.env.DTMUX_STATE_DIR = dir;
process.env.DTMUX_CONFIG = path.join(dir, 'config.yaml');
process.env.DTMUX_SWEEP_MS = '1';
process.env.DTMUX_TMUX_SOCKET = `dtmux-test-sweep-${process.pid}`;
const { sweepMachines } = await import('../server/machine-sweep.js');
const { recordMachine, listMachines } = await import('../server/machine-ledger.js');
const { sandboxName } = await import('../server/sandbox.js');
const { deleteMachine, forgetMachine } = await import('../server/remote-kinds.js');
const { sshArgs } = await import('../server/remote-ssh.js');
const { loadGoodRemotes } = await import('../server/config.js');
test.after(() => fs.rmSync(dir, { recursive: true }));

const state = path.join(dir, 'vms.json');
const there = (...names) => fs.writeFileSync(state, JSON.stringify({ vms: names.map((name) => ({ name, address: '192.0.2.7' })), volumes: [] }));
const left = () => JSON.parse(fs.readFileSync(state)).vms.map((v) => v.name);
fs.writeFileSync(path.join(dir, 'gateway.cjs'), `
const fs = require('fs'), [f, cmd, name] = process.argv.slice(2), s = JSON.parse(fs.readFileSync(f));
if (cmd === 'vm-delete') { s.vms = s.vms.filter((v) => v.name !== name); fs.writeFileSync(f, JSON.stringify(s)); }
console.log(JSON.stringify(s));`);
fs.writeFileSync(process.env.DTMUX_CONFIG, `remotes:
  old:
    kind: a-kind-that-was-renamed
    controller: [x]
  sandbox:
    kind: sandbox
    controller: [${JSON.stringify(process.execPath)}, ${JSON.stringify(path.join(dir, 'gateway.cjs'))}, ${JSON.stringify(state)}]
    image: img
    loadKey: load
    identity: ~/.ssh/id
`);

test('one whose time is up goes, also when it turns up late, and with another entry of the config wrong', async () => {
  const now = Math.floor(Date.now() / 1000);
  const [late, old] = [sandboxName('agent-sandbox', now - 60), sandboxName('agent-sandbox', now - 3600)];
  recordMachine('sandbox', late);
  recordMachine('sandbox', old);
  there(old, 'not-ours');
  const said = [];
  await sweepMachines((t) => said.push(t));
  assert.deepEqual(left(), ['not-ours']);
  assert.deepEqual(listMachines().map((m) => m.host), [late]); // not forgotten yet
  there(late, 'not-ours');
  await sweepMachines((t) => said.push(t));
  assert.deepEqual(left(), ['not-ours']);
  assert.equal(said.filter((t) => /settings are wrong: remotes\.old/.test(t)).length, 1); // said once
});

test('one that you deleted is deleted again, should it turn up late', async () => {
  const { sandbox } = loadGoodRemotes().remotes;
  const host = sandboxName('agent-sandbox', Math.floor(Date.now() / 1000) + 3000);
  recordMachine('sandbox', host);
  there('not-ours');
  await deleteMachine(sandbox, host, 'test');
  forgetMachine(sandbox, host);
  assert.ok(listMachines().some((m) => m.host === host));
  await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 3; i++) await sweepMachines(() => {});
  there(host, 'not-ours');
  for (let i = 0; i < 3; i++) await sweepMachines(() => {});
  assert.deepEqual(left(), ['not-ours']);
});

test('ssh to a sandbox takes only the host key it was given, and forwards nothing', () => {
  const { sandbox } = loadGoodRemotes().remotes;
  const args = sshArgs(sandbox, 'h', '192.0.2.7').join(' ');
  for (const o of ['StrictHostKeyChecking=yes', 'GlobalKnownHostsFile=/dev/null', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']) assert.ok(args.includes(`-o ${o}`), o);
  assert.ok(!args.includes('accept-new'));
});
